import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import * as osm from '../../src/services/webtools/osm.js';

const originalGet = axios.get;
const originalNow = Date.now;

describe('osm geocoding', () => {
  let now = 0;
  before(() => {
    // Advance time by 2s on every call so the Nominatim rate limiter never waits
    Date.now = () => { now += 2000; return now; };
  });
  after(() => {
    axios.get = originalGet;
    Date.now = originalNow;
  });

  it('geocode with string query', async () => {
    const mock = [{ name: 'Place', display_name: 'Place, City', lat: '1.1', lon: '2.2', category: 'place', type: 'house', osm_type: 'node', osm_id: '1' }];
    axios.get = async (url, config) => {
      if (url.includes('nominatim.openstreetmap.org/search')) return { data: mock };
      return originalGet(url, config);
    };
    const res = await osm.geocode('Place');
    assert.equal(res.length, 1);
    assert.equal(res[0].name, 'Place');
    assert.equal(res[0].lat, 1.1);
  });

  it('geocode with structured object', async () => {
    const mock = [{ name: 'Struct', display_name: 'Struct, Town', lat: '3.3', lon: '4.4', category: 'place', type: 'house', osm_type: 'way', osm_id: '2' }];
    let capturedParams;
    axios.get = async (url, config) => {
      if (url.includes('nominatim.openstreetmap.org/search')) {
        capturedParams = config.params;
        return { data: mock };
      }
      return originalGet(url, config);
    };
    const res = await osm.geocode({ street: '123 Main', city: 'Town', country: 'US' });
    assert.equal(res.length, 1);
    assert.equal(res[0].name, 'Struct');
    assert.equal(capturedParams.street, '123 Main');
    assert.equal(capturedParams.city, 'Town');
    assert.equal(capturedParams.country, 'US');
    assert.equal(capturedParams.q, undefined);
  });

  it('geocodeStructured throws on empty components', async () => {
    await assert.rejects(() => osm.geocodeStructured({}), /at least one structured address component is required/);
  });

  it('geocodeStructured returns places', async () => {
    const mock = [{ name: 'Direct', display_name: 'Direct, Area', lat: '5.5', lon: '6.6', category: 'place', type: 'city', osm_type: 'relation', osm_id: '3' }];
    axios.get = async (url, config) => {
      if (url.includes('nominatim.openstreetmap.org/search')) return { data: mock };
      return originalGet(url, config);
    };
    const res = await osm.geocodeStructured({ postalcode: '90210' });
    assert.equal(res.length, 1);
    assert.equal(res[0].name, 'Direct');
  });

  it('maps plugin geocode sends address parts as a structured search when no free text is given', async () => {
    const { default: MapsPlugin } = await import('../../src/api/plugins/maps.js');
    let captured;
    axios.get = async (url, config) => { captured = config.params; return { data: [{ name: 'Office', display_name: 'Office, Springfield', lat: '7', lon: '8' }] }; };
    const r = await new MapsPlugin({}).execute({ action: 'geocode', street: ' 742 Evergreen Terrace ', city: 'Springfield', postalcode: '' });
    assert.equal(r.success, true);
    assert.equal(captured.street, '742 Evergreen Terrace');
    assert.equal(captured.city, 'Springfield');
    assert.equal(captured.postalcode, undefined);
    assert.equal(captured.q, undefined);
  });
});
