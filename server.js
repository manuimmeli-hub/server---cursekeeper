const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const rooms = new Map();
const config = process.env;
const pending = new Map();

// ==========================================
// SUPABASE DATABASE
// ==========================================

const hash = x =>
  crypto.createHash('sha256').update(x).digest('hex');

const configured = () => !!(
  config.SUPABASE_URL &&
  config.SUPABASE_SECRET_KEY &&
  config.ITCH_CLIENT_ID &&
  config.ITCH_REDIRECT_URI
);

async function db(route, method = 'GET', body, prefer) {
  const key = config.SUPABASE_SECRET_KEY;

  const headers = {
    apikey: key,
    'Content-Type': 'application/json'
  };

  if (!key.startsWith('sb_secret_')) {
    headers.Authorization = 'Bearer ' + key;
  }

  if (prefer) headers.Prefer = prefer;

  const response = await fetch(
    config.SUPABASE_URL.replace(/\/$/, '') +
    '/rest/v1/' + route,
    {
      method,
      headers,
      body: body === undefined
        ? undefined
        : JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw Error(
      'Database request failed: ' + response.status
    );
  }

  const raw = await response.text();

  return raw ? JSON.parse(raw) : null;
}

// ==========================================
// PLAYER PROFILES
// ==========================================

async function profile(s, player, token) {
  const rows = await db(
    'ranked_stats?player_id=eq.' +
    player.id +
    '&select=mode,rp,games,wins,losses,draws'
  );

  if (s.readyState !== 1) return;

  s.player = player;
  s.token = token;

  s.ranks = Object.fromEntries(
    rows.map(v => [v.mode, v])
  );

  send(s, {
    type: 'rank_profile',
    token,
    username: player.username,
    ranks: s.ranks
  });
}

// ==========================================
// AUTOMATIC LOGIN
// ==========================================

async function resume(s, token) {
  if (
    !configured() ||
    s.player ||
    s.authBusy ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(token)
  ) return;

  s.authBusy = true;

  try {
    const rows = await db(
      'game_sessions?token_hash=eq.' +
      hash(token) +
      '&expires_at=gt.' +
      encodeURIComponent(new Date().toISOString()) +
      '&select=player_id'
    );

    if (!rows.length) {
      send(s, {
        type: 'auth_required'
      });

      return;
    }

    const players = await db(
      'players?id=eq.' +
      rows[0].player_id +
      '&select=id,username'
    );

    if (players.length) {
      await profile(s, players[0], token);
    }

  } catch (e) {
    send(s, {
      type: 'error',
      message: 'Account database unavailable'
    });
  } finally {
    s.authBusy = false;
  }
}

// ==========================================
// ITCH.IO OAUTH LOGIN
// ==========================================

function login(s) {
  if (!configured()) {
    return send(s, {
      type: 'error',
      message: 'Account login not configured'
    });
  }

  if (s.player || s.authBusy) return;

  if (s.room) {
    return send(s, {
      type: 'error',
      message: 'Leave the lobby before signing in'
    });
  }

  for (const [k, v] of pending) {
    if (
      v.socket === s ||
      v.expires < Date.now()
    ) {
      pending.delete(k);
    }
  }

  if (pending.size >= 500) {
    return send(s, {
      type: 'error',
      message: 'Login service busy'
    });
  }

  const state = crypto.randomBytes(32)
    .toString('hex');

  const verifier = crypto.randomBytes(48)
    .toString('base64url');

  pending.set(state, {
    socket: s,
    verifier,
    expires: Date.now() + 600000
  });

  const q = new URLSearchParams({
    client_id: config.ITCH_CLIENT_ID,
    scope: 'profile:me',
    redirect_uri: config.ITCH_REDIRECT_URI,
    response_type: 'code',
    state,
    code_challenge: crypto
      .createHash('sha256')
      .update(verifier)
      .digest('base64url'),
    code_challenge_method: 'S256'
  });

  send(s, {
    type: 'auth_url',
    url: 'https://itch.io/user/oauth?' + q
  });
}

// ==========================================
// ITCH.IO CALLBACK
// ==========================================

async function callback(req, res, url) {
  res.setHeader(
    'Cache-Control',
    'no-store'
  );

  res.setHeader(
    'Content-Type',
    'text/plain; charset=utf-8'
  );

  const state = url.searchParams.get('state');
  const a = pending.get(state);

  pending.delete(state);

  if (
    !a ||
    a.expires < Date.now() ||
    a.socket.readyState !== 1
  ) {
    res.statusCode = 400;

    return res.end(
      'Login expired. Return to Cursekeeper and try again.'
    );
  }

  const s = a.socket;

  s.authBusy = true;

  try {
    const code = url.searchParams.get('code');

    if (!code) throw Error('Denied');

    const tokenResponse = await fetch(
      'https://api.itch.io/oauth/token',
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: a.verifier,
          redirect_uri: config.ITCH_REDIRECT_URI,
          client_id: config.ITCH_CLIENT_ID
        }),
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!tokenResponse.ok) {
      throw Error('OAuth failed');
    }

    const { access_token } =
      await tokenResponse.json();

    const pr = await fetch(
      'https://api.itch.io/profile',
      {
        headers: {
          Authorization: 'Bearer ' + access_token
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!pr.ok) {
      throw Error('Profile failed');
    }

    const data = await pr.json();
    const u = data.user || data;

    if (
      !Number.isSafeInteger(u.id) ||
      typeof u.username !== 'string'
    ) {
      throw Error('Invalid profile');
    }

    const players = await db(
      'players?on_conflict=itch_id',
      'POST',
      {
        itch_id: u.id,
        username: u.username,
        last_login: new Date().toISOString()
      },
      'resolution=merge-duplicates,return=representation'
    );

    const token = crypto.randomBytes(32)
      .toString('hex');

    await db(
      'game_sessions',
      'POST',
      {
        token_hash: hash(token),
        player_id: players[0].id
      }
    );

    await profile(s, players[0], token);

    res.end(
      'Cursekeeper login successful. You can close this tab and return to the game.'
    );

  } catch (e) {
    send(s, {
      type: 'error',
      message: 'Login failed. Please retry.'
    });

    res.statusCode = 400;

    res.end(
      'Login failed. Return to the game and retry.'
    );

  } finally {
    s.authBusy = false;
  }
}

// ==========================================
// RANKED DIVISIONS
// ==========================================

const queueKey = (mode, max) =>
  `${mode}:${max}`;

const rankName = rp =>
  rp >= 2000 ? 'Legend' :
  rp >= 1900 ? 'Diamond III' :
  rp >= 1800 ? 'Diamond II' :
  rp >= 1700 ? 'Diamond I' :
  rp >= 1600 ? 'Platinum III' :
  rp >= 1500 ? 'Platinum II' :
  rp >= 1400 ? 'Platinum I' :
  rp >= 1300 ? 'Gold III' :
  rp >= 1200 ? 'Gold II' :
  rp >= 1100 ? 'Gold I' :
  rp >= 1000 ? 'Silver III' :
  rp >= 900 ? 'Silver II' :
  rp >= 800 ? 'Silver I' :
  rp >= 550 ? 'Bronze III' :
  rp >= 300 ? 'Bronze II' :
  'Bronze I';

function stat(s, key) {
  return s.ranks?.[key] || {
    rp: 1000,
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0
  };
}

// ==========================================
// PERMANENT RANKED STORAGE
// ==========================================

async function award(r, p, outcome) {
  if (
    !r.public ||
    p.rated ||
    !p.socket.player
  ) return;

  p.rated = true;

  const s = p.socket;
  const key = queueKey(r.mode, r.max);

  s.rankBusy = true;

  try {
    const v = await db(
      'rpc/record_rank',
      'POST',
      {
        p_match: r.matchId,
        p_player: s.player.id,
        p_mode: key,
        p_outcome: outcome,
        p_biome: r.biome,
        p_duration: Math.floor(r.time)
      }
    );

    s.ranks[key] = v;

    send(s, {
      type: 'rank_result',
      queue: key,
      ...v,
      tier: rankName(v.rp)
    });

  } catch (e) {
    send(s, {
      type: 'error',
      message: 'Rank save failed; contact support'
    });

    console.error('Rank save failed');

  } finally {
    s.rankBusy = false;
  }
}

function settle(r, alive) {
  if (!r.public) return;

  for (const p of r.players) {
    const won = alive.length && (
      r.mode === 'teams'
        ? p.team === alive[0].team
        : p.id === alive[0].id
    );

    award(
      r,
      p,
      alive.length
        ? (won ? 'win' : 'loss')
        : 'draw'
    );
  }
}

// ==========================================
// SKILL-BASED MATCHMAKING
// ==========================================

function alreadyQueued(s) {
  return [...rooms.values()].some(r =>
    r.public &&
    !r.finished &&
    r.players.some(p =>
      p.socket !== s &&
      p.socket.player?.id === s.player.id
    )
  );
}

function compatible(r, s, key) {
  const rp = stat(s, key).rp;

  return r.players.every(p =>
    Math.abs(
      stat(p.socket, key).rp - rp
    ) <= 100 + Math.floor(
      (Date.now() - p.queuedAt) / 15000
    ) * 100
  );
}

// ==========================================
// GLOBAL LEADERBOARDS
// ==========================================

async function leaderboard(s, d) {
  try {
    if (!s.player) return;

    const mode = d.mode === 'teams'
      ? 'teams'
      : 'ffa';

    const max = number(
      d.maxPlayers, 4, 2, 8
    );

    const key = queueKey(mode, max);

    const rows = await db(
      'ranked_stats?mode=eq.' +
      encodeURIComponent(key) +
      '&select=rp,wins,games,players(username)' +
      '&order=rp.desc&limit=20'
    );

    send(s, {
      type: 'leaderboard',
      rows: rows.map(v => ({
        name: v.players?.username || 'Player',
        rp: v.rp,
        wins: v.wins,
        games: v.games
      }))
    });

  } catch {
    send(s, {
      type: 'error',
      message: 'Leaderboard unavailable'
    });
  }
}

// ==========================================
// HTTP SERVER
// ==========================================

const server = http.createServer((req, res) => {
  const url = new URL(
    req.url,
    'https://server-cursekeeper.onrender.com'
  );

  if (url.pathname === '/auth/itch/callback') {
    return callback(req, res, url);
  }

  res.setHeader(
    'Content-Type',
    'application/json'
  );

  res.end(JSON.stringify({
    game: 'Cursekeeper',
    status: 'online',
    version: '0.39',
    lobbies: rooms.size,
    accountConfigured: configured()
  }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: 4096
});

// ==========================================
// UTILITY FUNCTIONS
// ==========================================

const send = (s, o) => {
  if (s.readyState === 1) {
    s.send(JSON.stringify(o));
  }
};

const broadcast = (r, o) =>
  r.players.forEach(p => send(p.socket, o));

const clamp = (v, a, b) =>
  Math.max(a, Math.min(b, v));

const number = (v, d, a, b) =>
  Number.isFinite(v)
    ? clamp(Math.round(v), a, b)
    : d;

// ==========================================
// HEROES
// ==========================================

const heroes = [
  'warden',
  'hunter',
  'guardian',
  'occultist',
  'alchemist',
  'duelist',
  'frostborn',
  'pyromancer',
  'reaper',
  'voidwalker'
];

const hero = h =>
  heroes.includes(h) ? h : 'warden';

// ==========================================
// PLAYER SYNCHRONIZATION
// ==========================================

const list = r => r.players.map(({
  id,
  name,
  team,
  x,
  y,
  hp,
  weapon,
  hero,
  face
}) => ({
  id,
  name,
  team,
  x,
  y,
  hp,
  weapon,
  hero,
  face
}));

const update = r => broadcast(r, {
  type: 'lobby',
  code: r.code,
  mode: r.mode,
  max: r.max,
  host: r.players[0]?.id,
  settings: r.settings,
  players: list(r),
  running: r.running,
  public: !!r.public
});

// ==========================================
// LEAVE LOBBY
// ==========================================

function leave(s) {
  const r = rooms.get(s.room);

  s.room = null;

  if (!r) return;

  const p = r.players.find(
    p => p.socket === s
  );

  if (p && r.running && r.public) {
    award(r, p, 'loss');
  }

  r.players = r.players.filter(
    p => p.socket !== s
  );

  if (!r.players.length) {
    rooms.delete(r.code);
  } else {
    update(r);
  }
}

// ==========================================
// ADD PLAYER
// ==========================================

function add(s, r, name, h) {
  s.room = r.code;

  r.players.push({
    socket: s,
    queuedAt: Date.now(),
    id: s.id,
    name: String(name || 'Player').slice(0, 20),
    hero: hero(h),
    face: 1,

    team: r.mode === 'teams'
      ? (
        r.players.filter(p => p.team === 0).length <=
        r.players.filter(p => p.team === 1).length
          ? 0
          : 1
      )
      : -1,

    x: 0,
    y: 0,
    hp: 100,
    weapon: 0,
    dx: 0,
    dy: 0,
    ax: 0,
    ay: 0,
    last: 0,
    cool: 0
  });

  update(r);
}

// ==========================================
// MATCH SETTINGS
// ==========================================

const rules = d => ({
  hp: number(d.hp, 100, 50, 250),
  skill: number(d.skill, 0, 0, 10),
  loot: number(d.loot, 10, 5, 20),
  zone: d.zone !== false
});

// ==========================================
// RANDOM MAP SHAPES
// ==========================================

const shapes = [
  [],
  [
    [-510, -250, 150, 100],
    [360, -250, 150, 100],
    [-510, 150, 150, 100],
    [360, 150, 150, 100]
  ],
  [
    [-510, -250, 180, 108],
    [330, -250, 180, 108],
    [-510, 142, 180, 108],
    [330, 142, 180, 108]
  ],
  [
    [-510, -92, 158, 184],
    [352, -92, 158, 184]
  ]
];

const blocked = (r, x, y, pad = 0) =>
  r.blocks.some(([a, b, w, h]) =>
    x > a - pad &&
    x < a + w + pad &&
    y > b - pad &&
    y < b + h + pad
  );

function crosses(r, x, y, nx, ny) {
  return r.blocks.some(([a, b, w, h]) => {
    let lo = 0;
    let hi = 1;

    for (const [v, d, min, max] of [
      [x, nx - x, a, a + w],
      [y, ny - y, b, b + h]
    ]) {
      if (Math.abs(d) < 1e-9) {
        if (v < min || v > max) {
          return false;
        }

        continue;
      }

      const t1 = (min - v) / d;
      const t2 = (max - v) / d;

      lo = Math.max(lo, Math.min(t1, t2));
      hi = Math.min(hi, Math.max(t1, t2));

      if (lo > hi) return false;
    }

    return true;
  });
}

// ==========================================
// WEAPONS
// ==========================================

const weapons = [
  { damage: 17, delay: .35, speed: 480, count: 1 },
  { damage: 11, delay: .65, speed: 420, count: 4 },
  { damage: 39, delay: .75, speed: 650, count: 1 },
  { damage: 9, delay: .15, speed: 560, count: 1 },
  { damage: 28, delay: .55, speed: 620, count: 1 },
  { damage: 16, delay: .48, speed: 530, count: 2 },
  { damage: 42, delay: .85, speed: 300, count: 1 }
];

// ==========================================
// START MATCH
// ==========================================

function start(r) {
  r.running = true;
  r.matchId = crypto.randomUUID();

  // Balance ranked teams by RP.

  if (r.public && r.mode === 'teams') {
    const sorted = [...r.players].sort(
      (a, b) =>
        stat(b.socket, queueKey(r.mode, r.max)).rp -
        stat(a.socket, queueKey(r.mode, r.max)).rp
    );

    sorted.forEach((p, i) => {
      p.team = (
        i % 4 === 0 ||
        i % 4 === 3
      ) ? 0 : 1;
    });
  }

  r.biome = r.biome === undefined
    ? crypto.randomInt(8)
    : (
      r.biome + crypto.randomInt(1, 8)
    ) % 8;

  r.seed = crypto.randomInt(2147483647);

  r.blocks = shapes[
    crypto.randomInt(shapes.length)
  ];

  r.finished = false;
  r.time = 0;
  r.nextLoot = r.settings.loot;
  r.bullets = [];
  r.drops = [];

  r.players.forEach((p, i) => {
    const a =
      i * 2 * Math.PI / r.players.length;

    p.x = 300 * Math.cos(a);
    p.y = 120 * Math.sin(a);

    p.hp =
      r.settings.hp +
      r.settings.skill * 5;

    p.weapon = 0;
    p.rated = false;
    p.dx = p.dy = p.ax = p.ay = 0;
    p.cool = 0;
  });

  update(r);

  broadcast(r, {
    type: 'start',
    biome: r.biome,
    seed: r.seed,
    blocks: r.blocks
  });
}

// ==========================================
// SERVER GAME LOOP
// ==========================================

function tick(r, dt) {
  if (!r.running) return;

  r.time += dt;

  const zone = r.settings.zone
    ? Math.max(
      80,
      240 - Math.max(0, r.time - 35) * 2
    )
    : 240;

  // Player movement.

  for (const p of r.players) {
    if (p.hp <= 0) continue;

    if (Date.now() - p.last > 350) {
      p.dx = p.dy = p.ax = p.ay = 0;
    }

    const nx = clamp(
      p.x + p.dx *
      (210 + r.settings.skill * 4) * dt,
      -490,
      490
    );

    const ny = clamp(
      p.y + p.dy *
      (210 + r.settings.skill * 4) * dt,
      -230,
      230
    );

    if (!blocked(r, nx, p.y, 18)) {
      p.x = nx;
    }

    if (!blocked(r, p.x, ny, 18)) {
      p.y = ny;
    }

    // Zone damage.

    if (
      Math.abs(p.y) > zone ||
      Math.abs(p.x) > zone * 2.1
    ) {
      p.hp = Math.max(
        0,
        p.hp - 9 * dt
      );
    }

    p.cool -= dt;

    const w = weapons[p.weapon];

    // Shooting.

    if (
      p.cool <= 0 &&
      Math.hypot(p.ax, p.ay) > .1
    ) {
      p.cool = w.delay;

      const a = Math.atan2(p.ay, p.ax);

      for (let i = 0; i < w.count; i++) {
        const b =
          a + (i - (w.count - 1) / 2) * .16;

        r.bullets.push({
          x: p.x,
          y: p.y,
          vx: Math.cos(b) * w.speed,
          vy: Math.sin(b) * w.speed,
          owner: p.id,
          team: p.team,

          damage:
            w.damage *
            (1 + r.settings.skill * .04),

          life: 1.5,
          weapon: p.weapon
        });
      }
    }

    // Collect loot.

    for (const d of r.drops) {
      if (
        !d.used &&
        Math.hypot(
          p.x - d.x,
          p.y - d.y
        ) < 24
      ) {
        if (d.kind === -1) {
          p.hp = Math.min(
            r.settings.hp +
            r.settings.skill * 5,
            p.hp + 25
          );
        } else {
          p.weapon = d.kind;
        }

        d.used = true;
      }
    }
  }

  r.drops = r.drops.filter(
    d => !d.used
  );

  // Spawn random loot.

  if (r.time >= r.nextLoot) {
    r.nextLoot += r.settings.loot;

    if (r.drops.length < 12) {
      let x = 0;
      let y = 0;

      for (let i = 0; i < 20; i++) {
        x = (Math.random() - .5) *
          Math.min(800, zone * 4);

        y = (Math.random() - .5) *
          Math.min(360, zone * 1.8);

        if (!blocked(r, x, y, 24)) {
          break;
        }

        x = 0;
        y = 0;
      }

      r.drops.push({
        x,
        y,

        kind: Math.random() < .45
          ? -1
          : 1 + Math.floor(Math.random() * 6)
      });
    }
  }

  // Projectile simulation.

  for (const b of r.bullets) {
    const ox = b.x;
    const oy = b.y;

    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.life -= dt;

    // Wall collisions.

    if (crosses(r, ox, oy, b.x, b.y)) {
      b.life = 0;
      continue;
    }

    // Player collisions.

    for (const p of r.players) {
      if (
        p.hp <= 0 ||
        p.id === b.owner ||
        (
          r.mode === 'teams' &&
          p.team === b.team
        )
      ) continue;

      const dx = b.x - ox;
      const dy = b.y - oy;

      const t = clamp(
        (
          (p.x - ox) * dx +
          (p.y - oy) * dy
        ) / (dx * dx + dy * dy || 1),
        0,
        1
      );

      if (
        Math.hypot(
          p.x - ox - t * dx,
          p.y - oy - t * dy
        ) < 18
      ) {
        p.hp = Math.max(
          0,
          p.hp - b.damage
        );

        b.life = 0;

        break;
      }
    }
  }

  r.bullets = r.bullets.filter(b =>
    b.life > 0 &&
    Math.abs(b.x) < 510 &&
    Math.abs(b.y) < 250
  );

  const alive = r.players.filter(
    p => p.hp > 0
  );

  // Synchronize game state.

  broadcast(r, {
    type: 'snapshot',
    players: list(r),

    bullets: r.bullets.map(({
      x,
      y,
      weapon,
      vx,
      vy
    }) => ({
      x,
      y,
      weapon,
      vx,
      vy
    })),

    drops: r.drops,
    zone
  });

  // Determine winner.

  if (
    alive.length <= 1 ||
    (
      r.mode === 'teams' &&
      new Set(
        alive.map(p => p.team)
      ).size <= 1
    )
  ) {
    r.running = false;
    r.finished = true;

    settle(r, alive);

    broadcast(r, {
      type: 'result',

      winner: alive.length
        ? (
          r.mode === 'teams'
            ? `Team ${alive[0].team + 1}`
            : alive[0].name
        )
        : 'Draw'
    });

    update(r);
  }
}

// ==========================================
// WEBSOCKET CONNECTION
// ==========================================

wss.on('connection', s => {
  s.id = crypto.randomUUID();
  s.room = null;

  send(s, {
    type: 'connected',
    id: s.id
  });

  let last = 0;

  s.on('message', raw => {
    try {
      const d = JSON.parse(raw);

      if (!d || typeof d !== 'object') {
        return;
      }

      const now = Date.now();

      if (
        d.type === 'input' &&
        now - last < 15
      ) return;

      if (d.type === 'input') {
        last = now;
      }

      const r = rooms.get(s.room);

      const p = r?.players.find(
        p => p.socket === s
      );

      const error = message => send(s, {
        type: 'error',
        message
      });

      switch (d.type) {

        // Automatic account login.

        case 'rank_login':

          resume(s, d.token);

          break;

        // Start itch.io authentication.

        case 'auth_begin':

          login(s);

          break;

        // Global leaderboard.

        case 'leaderboard':

          leaderboard(s, d);

          break;

        // Create private friendly lobby.

        case 'create_lobby': {
          if (rooms.size >= 100) {
            return error('Server full');
          }

          const mode = d.mode === 'teams'
            ? 'teams'
            : 'ffa';

          const max = number(
            d.maxPlayers,
            4,
            2,
            8
          );

          if (mode === 'teams' && max % 2) {
            return error(
              'Even player count required'
            );
          }

          leave(s);

          let code;

          do {
            code = crypto.randomBytes(3)
              .toString('hex')
              .toUpperCase();

          } while (rooms.has(code));

          const n = {
            code,
            mode,
            max,
            players: [],
            settings: rules(d),
            running: false
          };

          rooms.set(code, n);

          add(s, n, d.name, d.hero);

          break;
        }

        // Join private friendly lobby.

        case 'join_lobby': {
          const n = rooms.get(
            String(d.code)
              .trim()
              .toUpperCase()
          );

          if (
            !n ||
            n.public ||
            n.running ||
            n.players.length >= n.max
          ) {
            return error(
              'Lobby unavailable'
            );
          }

          if (n === r) return;

          leave(s);

          add(s, n, d.name, d.hero);

          break;
        }

        // Leave lobby.

        case 'leave_lobby':

          leave(s);

          break;

        // Select hero.

        case 'hero':

          if (r && !r.running && p) {
            p.hero = hero(d.hero);
            update(r);
          }

          break;

        // Ranked matchmaking.

        case 'quick_match': {
          if (!s.player) {
            return error(
              'Sign in with itch.io first'
            );
          }

          if (s.rankBusy) {
            return error(
              'Rank result saving'
            );
          }

          if (alreadyQueued(s)) {
            return error(
              'Account already in ranked queue or match'
            );
          }

          const mode = d.mode === 'teams'
            ? 'teams'
            : 'ffa';

          const max = number(
            d.maxPlayers,
            4,
            2,
            8
          );

          if (mode === 'teams' && max % 2) {
            return error(
              'Even player count required'
            );
          }

          if (
            r?.public &&
            !r.running &&
            !r.finished &&
            r.mode === mode &&
            r.max === max
          ) return;

          leave(s);

          let n = [...rooms.values()].find(v =>
            v.public &&
            !v.running &&
            !v.finished &&
            v.mode === mode &&
            v.max === max &&
            v.players.length < max &&
            compatible(
              v,
              s,
              queueKey(mode, max)
            )
          );

          if (!n) {
            if (rooms.size >= 100) {
              return error('Server full');
            }

            let code;

            do {
              code = crypto.randomBytes(3)
                .toString('hex')
                .toUpperCase();

            } while (rooms.has(code));

            n = {
              code,
              mode,
              max,
              public: true,
              players: [],
              settings: rules({}),
              running: false
            };

            rooms.set(code, n);
          }

          add(
            s,
            n,
            s.player.username,
            d.hero
          );

          if (n.players.length === max) {
            start(n);
          }

          break;
        }

        // Friendly match settings.

        case 'settings':

          if (
            r &&
            !r.public &&
            !r.running &&
            r.players[0] === p
          ) {
            r.settings = rules(d);
            update(r);
          }

          break;

        // Friendly team selection.

        case 'team':

          if (
            r &&
            !r.public &&
            !r.running &&
            r.mode === 'teams' &&
            p
          ) {
            p.team = number(
              d.team,
              0,
              0,
              1
            );

            update(r);
          }

          break;

        // Start private match.

        case 'start':

          if (
            r &&
            !r.public &&
            !r.running &&
            r.players[0] === p
          ) {
            if (r.players.length < 2) {
              return error(
                'Need two players'
              );
            }

            if (
              r.mode === 'teams' &&
              r.players.filter(
                p => p.team === 0
              ).length !==
              r.players.filter(
                p => p.team === 1
              ).length
            ) {
              return error(
                'Teams must be equal'
              );
            }

            start(r);
          }

          break;

        // Server-authoritative player input.

        case 'input':

          if (r?.running && p) {
            for (const k of [
              'dx',
              'dy',
              'ax',
              'ay'
            ]) {
              p[k] = Number.isFinite(d[k])
                ? clamp(d[k], -1, 1)
                : 0;
            }

            for (const pair of [
              ['dx', 'dy'],
              ['ax', 'ay']
            ]) {
              const n = Math.max(
                1,
                Math.hypot(
                  p[pair[0]],
                  p[pair[1]]
                )
              );

              p[pair[0]] /= n;
              p[pair[1]] /= n;
            }

            if (Math.abs(p.ax) > .05) {
              p.face = Math.sign(p.ax);

            } else if (
              Math.abs(p.dx) > .05
            ) {
              p.face = Math.sign(p.dx);
            }

            p.last = now;
          }

          break;

        // Connection check.

        case 'ping':

          send(s, {
            type: 'pong'
          });

          break;
      }

    } catch {
      send(s, {
        type: 'error',
        message: 'Invalid request'
      });
    }
  });

  s.on('close', () => leave(s));
  s.on('error', () => leave(s));
});

// ==========================================
// SERVER SIMULATION: 20 TICKS PER SECOND
// ==========================================

setInterval(() => {
  for (const r of rooms.values()) {
    tick(r, .05);
  }
}, 50);

// ==========================================
// EXPANDING RANKED MATCHMAKING
// ==========================================

setInterval(() => {
  const waiting = [...rooms.values()].filter(r =>
    r.public &&
    !r.running &&
    !r.finished
  );

  for (const a of waiting) {
    if (
      !rooms.has(a.code) ||
      a.running
    ) continue;

    for (const b of waiting) {
      if (
        a === b ||
        !rooms.has(b.code) ||
        b.running ||
        a.mode !== b.mode ||
        a.max !== b.max ||
        a.players.length + b.players.length > a.max
      ) continue;

      if (
        !b.players.every(p =>
          compatible(
            a,
            p.socket,
            queueKey(a.mode, a.max)
          )
        )
      ) continue;

      for (const p of b.players) {
        p.socket.room = a.code;
        a.players.push(p);
      }

      rooms.delete(b.code);

      update(a);

      if (a.players.length === a.max) {
        start(a);
        break;
      }
    }
  }
}, 1000);

// ==========================================
// START RENDER SERVER
// ==========================================

server.listen(
  process.env.PORT || 3000,
  '0.0.0.0'
);
