import test from 'node:test';
import assert from 'node:assert/strict';
import { StoreGames } from '../../src/services/store/storeGames.js';

const quiet = { info() {}, warn() {}, debug() {} };

// A fake AvatarX page: a queue of /agent/v1/game answers and an event stream, recording what the agent posted.
function page({ games, events = [] }) {
  const posted = [];
  const call = async (method, route, body) => {
    if (method === 'GET' && route === '/agent/v1/game') return games.length > 1 ? games.shift() : games[0];
    if (method === 'GET' && route.startsWith('/agent/v1/game/events')) {
      const after = Number(route.split('after=')[1]);
      return { live: true, events: events.filter(e => e.seq > after).slice(0, 100) };
    }
    posted.push({ route, body: JSON.parse(body) });
    return {};
  };
  return { call, posted };
}

function store(answers = {}) {
  const seen = [];
  const api = async (method, route, { key, body } = {}) => {
    seen.push({ method, route, key, body });
    const a = answers[`${method} ${route}`];
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a(body) : a;
  };
  return { api, seen };
}

test('a game from the page: session started, every event relayed in order, acks back, the end and its result', async () => {
  const start = { id: 'r1', kind: 'start', game: 'scrapyard-holdout', loadout: ['itm_P1', 'itm_A1'] };
  const events = [{ seq: 1, t_ms: 100, kind: 'shot', serial: 'itm_P1' }, { seq: 2, t_ms: 300, kind: 'hit', shot_seq: 1, instance: 'w1e1', part: 'core' }];
  const { call, posted } = page({ games: [{ request: start, live: false }, { request: null, live: true, sid: 'gs1' }, { request: { id: 'r2', kind: 'end', sid: 'gs1' }, live: true, sid: 'gs1' }, { request: null, live: false }], events });
  const { api, seen } = store({
    'post /api/games/scrapyard-holdout/sessions': { session: { id: 'gs1', shooter: 's1' }, waves: [] },
    'post /api/games/sessions/gs1/events': (b) => ({ last_accepted_seq: b.events.at(-1).seq, rejected: [], strikes: 0, max_strikes: 5, status: 'open', score: 100, waves_cleared: 0, game_over: false,
      ammo: { itm_P1: { shooter: 's1', magazine: 15, loaded: 14, reserve: 45, reload_until_ms: null } } }),
    'post /api/games/sessions/gs1/end': { status: 'ended', result: { score: 900, waves_cleared: 1, won: false } }
  });
  const g = new StoreGames({ caller: async () => call, api, key: async () => 'bnba_k', logger: quiet, sleep: async () => {} });
  await g.round();
  assert.deepEqual(seen[0], { method: 'post', route: '/api/games/scrapyard-holdout/sessions', key: 'bnba_k', body: { loadout: ['itm_P1', 'itm_A1'], client: 'AvatarX' } });
  assert.deepEqual(posted[0], { route: '/agent/v1/game', body: { request: 'r1', session: { session: { id: 'gs1', shooter: 's1' }, waves: [] }, shooters: { owner: 's1', agent: 's1' } } });
  const sent = seen.filter(s => s.route.endsWith('/events')).flatMap(s => s.body.events.map(e => e.seq));
  assert.deepEqual(sent, [1, 2], 'each event once, in order, as the page wrote it');
  assert.deepEqual(seen.find(s => s.route.endsWith('/events')).body.events, events);
  const ack = posted.find(p => p.route === '/agent/v1/game/acks').body;
  assert.equal(ack.last_accepted_seq, 2); assert.equal(ack.score, 100); assert.equal(ack.game_over, false);
  // The store's round count goes to the page as given (store 0.106.0): rounds left are never the page's own tally.
  assert.deepEqual(ack.ammo, { itm_P1: { shooter: 's1', magazine: 15, loaded: 14, reserve: 45, reload_until_ms: null } });
  assert.deepEqual(posted.at(-1), { route: '/agent/v1/game', body: { request: 'r2', result: { score: 900, waves_cleared: 1, won: false } } });
});

test('a refused start tells the page why and plays nothing', async () => {
  const { call, posted } = page({ games: [{ request: { id: 'r1', kind: 'start', loadout: ['itm_X'] }, live: false }] });
  const refused = Object.assign(new Error('serial itm_X already in play (conflict)'), { status: 409 });
  const { api, seen } = store({ 'post /api/games/scrapyard-holdout/sessions': refused });
  await new StoreGames({ caller: async () => call, api, key: async () => 'k', logger: quiet, sleep: async () => {} }).round();
  assert.deepEqual(posted, [{ route: '/agent/v1/game', body: { request: 'r1', error: 'serial itm_X already in play (conflict)' } }]);
  assert.equal(seen.length, 1);
});

test('a session the store closed (409) takes no more events; the page hears the error', async () => {
  const { call, posted } = page({ games: [{ request: null, live: true, sid: 'gs1' }], events: [{ seq: 5, kind: 'shot' }] });
  const g = new StoreGames({ caller: async () => call, api: async () => { throw Object.assign(new Error('session not open'), { status: 409 }); }, key: async () => 'k', logger: quiet });
  assert.deepEqual(await g.flush(call, 'gs1', 0), { cursor: 0, open: false });
  assert.deepEqual(posted, [{ route: '/agent/v1/game/acks', body: { error: 'session not open' } }]);
});

test('restarted mid-game: an open store session carries on from the page; nothing when AvatarX is not set up', async () => {
  const { call } = page({ games: [{ request: null, live: true, sid: 'gs9' }, { request: null, live: false }], events: [{ seq: 1, kind: 'shot' }] });
  const { api, seen } = store({ 'get /api/games/sessions/gs9': { status: 'open' }, 'post /api/games/sessions/gs9/events': { status: 'open', last_accepted_seq: 1 } });
  await new StoreGames({ caller: async () => call, api, key: async () => 'k', logger: quiet, sleep: async () => {} }).round();
  assert.deepEqual(seen.map(s => `${s.method} ${s.route}`), ['get /api/games/sessions/gs9', 'post /api/games/sessions/gs9/events']);
  let asked = false;
  await new StoreGames({ caller: async () => null, api: async () => { asked = true; }, key: async () => 'k', logger: quiet }).round();
  assert.equal(asked, false);
});

test('a join and an as-owner start pass the page\'s own fields; nothing the page did not set is sent', async () => {
  const join = { id: 'r9', kind: 'join', sid: 'gs7', loadout: ['itm_P1'], avatar: 'fit-abc', for_link: 'lnk_1', as_owner: true };
  const { call, posted } = page({ games: [{ request: join, live: false }, { request: null, live: false }] });
  const { api, seen } = store({ 'post /api/games/sessions/gs7/join': { session: { id: 'gs7', shooter: 's2' }, guns: [] }, 'post /api/games/sessions/gs7/events': { status: 'open' } });
  const g = new StoreGames({ caller: async () => call, api, key: async () => 'bnba_k', logger: quiet, sleep: async () => {} });
  await g.round();
  assert.deepEqual(seen[0], { method: 'post', route: '/api/games/sessions/gs7/join', key: 'bnba_k', body: { loadout: ['itm_P1'], avatar: 'fit-abc', for_link: 'lnk_1', as_owner: true } });
  assert.deepEqual(posted[0].body.shooters, { owner: 's2', agent: 's2' });
  const plain = { id: 'r1', kind: 'start', game: 'scrapyard-holdout', loadout: ['itm_P1'] };
  const p2 = page({ games: [{ request: plain, live: false }, { request: null, live: false }] });
  const s2 = store({ 'post /api/games/scrapyard-holdout/sessions': { session: { id: 'gs1', shooter: 's1' } } });
  await new StoreGames({ caller: async () => p2.call, api: s2.api, key: async () => 'bnba_k', logger: quiet, sleep: async () => {} }).round();
  assert.deepEqual(s2.seen[0].body, { loadout: ['itm_P1'], client: 'AvatarX' }, 'a plain start is as before');
});

test('for_link true or as_owner alone: the relay fills in its own link; with no link the page is told and nothing is sent', async () => {
  const join = { id: 'r9', kind: 'join', sid: 'gs7', loadout: ['itm_O1'], as_owner: true };
  const { call, posted } = page({ games: [{ request: join, live: false }, { request: null, live: false }] });
  const { api, seen } = store({ 'post /api/games/sessions/gs7/join': { session: { id: 'gs7', shooter: 's2' } }, 'post /api/games/sessions/gs7/events': { status: 'open' } });
  await new StoreGames({ caller: async () => call, api, key: async () => 'bnba_k', ownerLink: async () => 'lnk_mine', logger: quiet, sleep: async () => {} }).round();
  assert.deepEqual(seen[0].body, { loadout: ['itm_O1'], as_owner: true, for_link: 'lnk_mine' });
  const start = { id: 'r1', kind: 'start', loadout: ['itm_P1'], for_link: true };
  const p2 = page({ games: [{ request: start, live: false }, { request: null, live: false }] });
  const s2 = store({ 'post /api/games/scrapyard-holdout/sessions': { session: { id: 'gs1', shooter: 's1' } } });
  await new StoreGames({ caller: async () => p2.call, api: s2.api, key: async () => 'bnba_k', ownerLink: async () => 'lnk_mine', logger: quiet, sleep: async () => {} }).round();
  assert.equal(s2.seen[0].body.for_link, 'lnk_mine');
  const p3 = page({ games: [{ request: join, live: false }, { request: null, live: false }] });
  const s3 = store({});
  await new StoreGames({ caller: async () => p3.call, api: s3.api, key: async () => 'bnba_k', ownerLink: async () => null, logger: quiet, sleep: async () => {} }).round();
  assert.equal(s3.seen.length, 0, 'nothing sent without a link');
  assert.match(p3.posted[0].body.error, /no link to the owner/);
});

test('a join the page sends while its game is live (AvatarX 0.4.136) is answered once and the game keeps playing', async () => {
  const start = { id: 'r1', kind: 'start', loadout: ['itm_A1'], for_link: true };
  const join = { id: 'r2', kind: 'join', sid: 'gs1', loadout: ['itm_O1'], as_owner: true, for_link: true };
  const { call, posted } = page({ games: [{ request: start, live: false }, { request: join, live: true, sid: 'gs1' }, { request: join, live: true, sid: 'gs1' }, { request: join, live: true, sid: 'gs1' }, { request: { id: 'r3', kind: 'end', sid: 'gs1' }, live: true, sid: 'gs1' }, { request: null, live: false }], events: [{ seq: 1, kind: 'shot', serial: 'itm_A1' }] });
  const { api, seen } = store({
    'post /api/games/scrapyard-holdout/sessions': { session: { id: 'gs1', shooter: 's1' } },
    'post /api/games/sessions/gs1/join': { session: { id: 'gs1', shooter: 's2' }, guns: [{ serial: 'itm_O1', shooter: 's2' }] },
    'post /api/games/sessions/gs1/events': { last_accepted_seq: 1, status: 'open' },
    'post /api/games/sessions/gs1/end': { status: 'ended', result: { score: 50 } }
  });
  await new StoreGames({ caller: async () => call, api, key: async () => 'bnba_k', ownerLink: async () => 'lnk_mine', logger: quiet, sleep: async () => {} }).round();
  const joins = seen.filter(x => x.route.endsWith('/join'));
  assert.equal(joins.length, 1, 'answered once');
  assert.deepEqual(joins[0].body, { loadout: ['itm_O1'], for_link: 'lnk_mine', as_owner: true });
  const toPage = posted.filter(x => x.route === '/agent/v1/game').map(x => x.body);
  assert.equal(toPage.find(b => b.request === 'r2').session.session.shooter, 's2', 'the store\'s join answer whole');
  assert.ok(seen.some(x => x.route.endsWith('/end')), 'the same game played to its end');
});
