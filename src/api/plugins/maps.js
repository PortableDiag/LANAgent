import { BasePlugin } from '../core/basePlugin.js';
import { extractParams } from '../../services/webtools/extractParams.js';
import { geocode, STRUCTURED_FIELDS, reverse, route, timezone, nearby, resolvePoint, haversine, elevation } from '../../services/webtools/osm.js';

const MAX_BATCH_SIZE = 25;
const BATCH_CONCURRENCY = 4;
// Each route geocodes two places through Nominatim, which osm.js serialises 1.1 s apart
// process-wide, so a route batch is capped lower than the other batches (10 routes ≈ 22 s).
const MAX_ROUTE_BATCH = 10;

/**
 * Run asynchronous work over a collection with a bounded number of workers.
 *
 * @param {Array} items
 * @param {number} concurrency
 * @param {(item: *, index: number) => Promise<*>} worker
 * @returns {Promise<Array>}
 */
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;

      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        results[index] = {
          success: false,
          index,
          error: error.message
        };
      }
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/** "Driving: 3.2 km, about 12 min" plus the endpoints and, when present, the directions. */
function formatRoute(r) {
  const h = Math.floor(r.durationMin / 60), m = r.durationMin % 60;
  const time = h ? `${h} h ${m} min` : `${m} min`;
  return `${r.mode === 'car' ? 'Driving' : r.mode === 'bike' ? 'Cycling' : 'Walking'}: ${r.distanceKm} km, about ${time}\nFrom: ${r.from.name}\nTo: ${r.to.name}${r.directions.length ? `\n\n${r.directions.map((d, i) => `${i + 1}. ${d}`).join('\n')}` : ''}`;
}

/** A route endpoint as the caller gave it, readable in a chat line. */
const placeLabel = (v) => (v && typeof v === 'object' ? (v.name || `${v.lat},${v.lon ?? v.lng}`) : String(v ?? '?'));

/** One chat line per batch item: the input, then its answer or its error. */
function summarizeBatch(results, label) {
  if (!results.length) return 'Nothing to look up.';
  return results.map(r => `${r.index + 1}. ${label(r)}: ${r.success ? r.result.replace(/\n/g, '; ') : `failed — ${r.error}`}`).join('\n');
}

/**
 * Maps from OpenStreetMap, no key needed: find a place, name a coordinate, directions and
 * travel time, what's nearby, distance between two places, and a place's time zone.
 */
export default class MapsPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'maps';
    this.version = '1.0.0';
    this.description = 'OpenStreetMap maps: geocode places, directions and travel time, nearby places, distances, time zones and elevation';
    this.commands = [
      { command: 'geocode', description: 'Find a place or address and give its coordinates',
        usage: 'geocode({ query: "Eiffel Tower" })  // or address parts: geocode({ street: "10 Downing St", city: "London", country: "UK" }) — street, city, county, state, country, postalcode', examples: ['where is the eiffel tower', 'get the coordinates of 10 downing street', 'find this address on the map'] },
      { command: 'reverse', description: 'Say what address or place is at a latitude/longitude',
        usage: 'reverse({ lat: 48.8584, lon: 2.2945 })', examples: ['what is at 48.8584, 2.2945', 'which address are these coordinates'] },
      { command: 'geocodeBatch', description: 'Find up to 25 places or addresses in one request',
        usage: 'geocodeBatch({ queries: ["Eiffel Tower", "Big Ben"] })', examples: ['find several places on the map', 'geocode these addresses'] },
      { command: 'reverseBatch', description: 'Identify the places at up to 25 latitude/longitude points',
        usage: 'reverseBatch({ points: [{ lat: 48.8584, lon: 2.2945 }] })', examples: ['identify several coordinates', 'reverse geocode these points'] },
      { command: 'route', description: 'Directions, distance and travel time between two places by car, bike or on foot',
        usage: 'route({ from: "Louvre, Paris", to: "Eiffel Tower", mode: "car" })  // mode: car | bike | foot',
        examples: ['how long to drive from the louvre to the eiffel tower', 'directions from here to the station on foot', 'how far is it to cycle from A to B'] },
      { command: 'routeBatch', description: 'Distance and travel time for up to 10 origin/destination pairs in one request (directions: true adds turn-by-turn steps)',
        usage: 'routeBatch({ routes: [{ from: "Louvre, Paris", to: "Eiffel Tower", mode: "car" }], directions: false })',
        examples: ['get directions for multiple routes at once', 'batch route from A to B and C to D'] },
      { command: 'nearby', description: 'Find places of a kind near somewhere (cafes, pharmacies, fuel, EV charging, supermarkets, parks…)',
        usage: 'nearby({ near: "Times Square", what: "pharmacy", radius: 1000 })',
        examples: ['find a pharmacy near times square', 'coffee shops near the office', 'nearest ev charging station to this address'] },
      { command: 'distance', description: 'Straight-line distance between two places',
        usage: 'distance({ from: "London", to: "Paris" })', examples: ['how far is london from paris as the crow flies', 'distance between these two cities'] },
      { command: 'timezone', description: 'What time it is right now in a city, country or place: current local time, date and time zone',
        usage: 'timezone({ place: "Tokyo" })  // or lat/lon', examples: ['what time is it in tokyo right now', 'what time is it in London', 'what\'s the time in Paris', 'current time in Sydney', 'what time zone is denver in', 'local time at these coordinates'] },
      { command: 'elevation', description: 'Ground elevation (height above sea level) of a place or coordinate',
        usage: 'elevation({ place: "Denver" })  // or lat/lon', examples: ['what is the elevation of denver', 'how high above sea level is this address', 'altitude at 46.5763, 7.9904'] }
    ];
  }

  /**
   * Geocode multiple place queries while preserving each individual result.
   *
   * @param {Object} params
   * @returns {Promise<Object>}
   */
  async geocodeBatch(params = {}) {
    if (!Array.isArray(params.queries)) {
      return { success: false, error: 'queries must be an array' };
    }
    if (params.queries.length > MAX_BATCH_SIZE) {
      return { success: false, error: `queries may contain at most ${MAX_BATCH_SIZE} items` };
    }

    const results = await mapWithConcurrency(params.queries, BATCH_CONCURRENCY, async (query, index) => {
      try {
        const places = await geocode(query, { limit: params.limit });
        return {
          success: true,
          index,
          query,
          places,
          result: places.length
            ? places.map(x => `${x.address} — ${x.lat.toFixed(5)}, ${x.lon.toFixed(5)}`).join('\n')
            : 'No match on the map.'
        };
      } catch (error) {
        return { success: false, index, query, error: error.message };
      }
    });

    // Every other maps action carries a `result` line for chat replies; a batch does too.
    return { success: true, results, result: summarizeBatch(results, r => r.query) };
  }

  /**
   * Reverse-geocode multiple coordinate points while preserving each individual result.
   *
   * @param {Object} params
   * @returns {Promise<Object>}
   */
  async reverseBatch(params = {}) {
    if (!Array.isArray(params.points)) {
      return { success: false, error: 'points must be an array' };
    }
    if (params.points.length > MAX_BATCH_SIZE) {
      return { success: false, error: `points may contain at most ${MAX_BATCH_SIZE} items` };
    }

    const results = await mapWithConcurrency(params.points, BATCH_CONCURRENCY, async (point, index) => {
      try {
        const lat = Array.isArray(point) ? point[0] : point?.lat ?? point?.latitude;
        const lon = Array.isArray(point) ? point[1] : point?.lon ?? point?.lng ?? point?.longitude;
        const place = await reverse(lat, lon);
        return {
          success: true,
          index,
          point,
          place,
          result: place.address
        };
      } catch (error) {
        return { success: false, index, point, error: error.message };
      }
    });

    return { success: true, results, result: summarizeBatch(results, r => Array.isArray(r.point) ? r.point.join(', ') : `${r.point?.lat ?? r.point?.latitude}, ${r.point?.lon ?? r.point?.lng ?? r.point?.longitude}`) };
  }

  /**
   * Distance and travel time for several origin/destination pairs, each result kept separately.
   * Turn-by-turn directions are left out unless `directions: true` (ten lists of steps would
   * drown a chat reply).
   *
   * @param {{routes: Array<{from, to, mode?}>, directions?: boolean}} params
   * @param {{routeFn?: Function}} [deps] - injectable router for tests
   * @returns {Promise<Object>}
   */
  async routeBatch(params = {}, { routeFn = route } = {}) {
    if (!Array.isArray(params.routes)) {
      return { success: false, error: 'routes must be an array' };
    }
    if (params.routes.length > MAX_ROUTE_BATCH) {
      return { success: false, error: `routes may contain at most ${MAX_ROUTE_BATCH} items` };
    }
    const steps = params.directions === true;

    const results = await mapWithConcurrency(params.routes, BATCH_CONCURRENCY, async (item, index) => {
      const from = item?.from ?? item?.origin ?? item?.start;
      const to = item?.to ?? item?.destination ?? item?.end;
      try {
        if (from == null || to == null) throw new Error('each route needs a from and a to');
        const mode = item.mode || item.profile || 'car';
        const r = await routeFn(from, to, { mode, steps });
        return { success: true, index, from, to, mode: r.mode, route: r, result: formatRoute(r) };
      } catch (error) {
        return { success: false, index, from, to, error: error.message };
      }
    });

    return { success: true, results, result: summarizeBatch(results, r => `${placeLabel(r.from)} → ${placeLabel(r.to)}`) };
  }

  async execute(params = {}) {
    const { action, ...p } = await extractParams(this, params.action, params);
    try {
      switch (action) {
        case 'geocode': {
          // Free text when given; otherwise address parts (street, city, postalcode…) as a structured search.
          const text = p.query || p.place || p.address || p.location;
          const parts = !text && STRUCTURED_FIELDS.some(k => p[k]) ? Object.fromEntries(STRUCTURED_FIELDS.map(k => [k, p[k]])) : null;
          const places = await geocode(parts || text, { limit: p.limit });
          return { success: true, places, result: places.length ? places.map(x => `${x.address} — ${x.lat.toFixed(5)}, ${x.lon.toFixed(5)}`).join('\n') : 'No match on the map.' };
        }
        case 'reverse': {
          const r = await reverse(p.lat ?? p.latitude, p.lon ?? p.lng ?? p.longitude);
          return { success: true, place: r, result: r.address };
        }
        case 'geocodeBatch':
          return await this.geocodeBatch(p);
        case 'reverseBatch':
          return await this.reverseBatch(p);
        case 'route': {
          const r = await route(p.from || p.origin || p.start, p.to || p.destination || p.end, { mode: p.mode || p.profile });
          return { success: true, ...r, result: formatRoute(r) };
        }
        case 'routeBatch':
          return await this.routeBatch(p);
        case 'nearby': {
          const r = await nearby(p.near || p.location || p.place, p.what || p.category || p.type || p.query, { radius: p.radius, limit: p.limit });
          return { success: true, ...r, result: r.places.length ? r.places.map(x => `• ${x.name} — ${x.distanceM} m${x.address ? `, ${x.address}` : ''}${x.openingHours ? ` (${x.openingHours})` : ''}`).join('\n') : `Nothing tagged ${r.category} within ${r.radiusM} m.` };
        }
        case 'distance': {
          const [a, b] = [await resolvePoint(p.from), await resolvePoint(p.to)];
          const km = haversine(a.lat, a.lon, b.lat, b.lon) / 1000;
          return { success: true, from: a, to: b, km: +km.toFixed(2), miles: +(km * 0.621371).toFixed(2), result: `${km.toFixed(1)} km (${(km * 0.621371).toFixed(1)} mi) in a straight line` };
        }
        case 'timezone': {
          const pt = p.lat != null ? await resolvePoint({ lat: p.lat, lon: p.lon ?? p.lng }) : await resolvePoint(p.place || p.location || p.query);
          const r = await timezone(pt.lat, pt.lon);
          return { success: true, place: pt.name, ...r, result: `${pt.name}: ${r.timezone} (${r.utcOffset}) — ${r.localTime}` };
        }
        case 'elevation': {
          const pt = p.lat != null || p.latitude != null
            ? await resolvePoint({ lat: p.lat ?? p.latitude, lon: p.lon ?? p.lng ?? p.longitude })
            : await resolvePoint(p.place || p.location || p.query);
          const m = await elevation(pt.lat, pt.lon);
          return { success: true, place: pt.name, lat: pt.lat, lon: pt.lon, elevationM: m, elevationFt: Math.round(m * 3.28084), result: `${pt.name}: ${Math.round(m)} m (${Math.round(m * 3.28084)} ft) above sea level` };
        }
        default:
          return { success: false, error: `Unknown action '${action}'. Use: geocode, reverse, geocodeBatch, reverseBatch, route, routeBatch, nearby, distance, timezone, elevation` };
      }
    } catch (error) {
      this.logger.warn(`maps ${action} failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }
}
