const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const rooms = new Map();

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    game: 'Cursekeeper',
    status: 'online',
    version: '0.37',
    lobbies: rooms.size
  }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: 4096
});

const send = (s, o) => {
  if (s.readyState === 1)
    s.send(JSON.stringify(o));
};

const broadcast = (r, o) =>
  r.players.forEach(p => send(p.socket, o));

const clamp = (v, a, b) =>
  Math.max(a, Math.min(b, v));

const number = (v, d, a, b) =>
  Number.isFinite(v)
    ? clamp(Math.round(v), a, b)
    : d;

// HEROES

const heroes = [
  "warden",
  "hunter",
  "guardian",
  "occultist",
  "alchemist",
  "duelist",
  "frostborn",
  "pyromancer",
  "reaper",
  "voidwalker"
];

const hero = h =>
  heroes.includes(h) ? h : "warden";

// PLAYER SYNCHRONIZATION

const list = r => r.players.map(({
  id, name, team, x, y, hp, weapon, hero, face
}) => ({
  id, name, team, x, y, hp, weapon, hero, face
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

function leave(s) {
  const r = rooms.get(s.room);
  s.room = null;

  if (!r) return;

  r.players = r.players.filter(
    p => p.socket !== s
  );

  if (!r.players.length)
    rooms.delete(r.code);
  else
    update(r);
}

function add(s, r, name, h) {
  s.room = r.code;

  r.players.push({
    socket: s,
    id: s.id,
    name: String(name || 'Player').slice(0, 20),
    hero: hero(h),
    face: 1,
    team: r.mode === 'teams'
      ? (
        r.players.filter(p => p.team === 0).length <=
        r.players.filter(p => p.team === 1).length
          ? 0 : 1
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

// MATCH SETTINGS

const rules = d => ({
  hp: number(d.hp, 100, 50, 250),
  skill: number(d.skill, 0, 0, 10),
  loot: number(d.loot, 10, 5, 20),
  zone: d.zone !== false
});

// MAP GENERATION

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
        if (v < min || v > max)
          return false;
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

// WEAPONS

const weapons = [
  { damage: 17, delay: .35, speed: 480, count: 1 },
  { damage: 11, delay: .65, speed: 420, count: 4 },
  { damage: 39, delay: .75, speed: 650, count: 1 },
  { damage: 9, delay: .15, speed: 560, count: 1 },
  { damage: 28, delay: .55, speed: 620, count: 1 },
  { damage: 16, delay: .48, speed: 530, count: 2 },
  { damage: 42, delay: .85, speed: 300, count: 1 }
];

// START MATCH

function start(r) {
  r.running = true;

  r.biome = r.biome === undefined
    ? crypto.randomInt(8)
    : (r.biome + crypto.randomInt(1, 8)) % 8;

  r.seed = crypto.randomInt(2147483647);
  r.blocks = shapes[crypto.randomInt(shapes.length)];

  r.finished = false;
  r.time = 0;
  r.nextLoot = r.settings.loot;
  r.bullets = [];
  r.drops = [];

  r.players.forEach((p, i) => {
    const a = i * 2 * Math.PI / r.players.length;

    p.x = 300 * Math.cos(a);
    p.y = 120 * Math.sin(a);
    p.hp = r.settings.hp + r.settings.skill * 5;
    p.weapon = 0;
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

// SERVER GAME LOOP

function tick(r, dt) {
  if (!r.running) return;

  r.time += dt;

  const zone = r.settings.zone
    ? Math.max(
        80,
        240 - Math.max(0, r.time - 35) * 2
      )
    : 240;

  for (const p of r.players) {
    if (p.hp <= 0) continue;

    if (Date.now() - p.last > 350)
      p.dx = p.dy = p.ax = p.ay = 0;

    const nx = clamp(
      p.x + p.dx * (210 + r.settings.skill * 4) * dt,
      -490,
      490
    );

    const ny = clamp(
      p.y + p.dy * (210 + r.settings.skill * 4) * dt,
      -230,
      230
    );

    if (!blocked(r, nx, p.y, 18))
      p.x = nx;

    if (!blocked(r, p.x, ny, 18))
      p.y = ny;

    if (
      Math.abs(p.y) > zone ||
      Math.abs(p.x) > zone * 2.1
    )
      p.hp = Math.max(0, p.hp - 9 * dt);

    p.cool -= dt;

    const w = weapons[p.weapon];

    // SHOOTING

    if (
      p.cool <= 0 &&
      Math.hypot(p.ax, p.ay) > .1
    ) {
      p.cool = w.delay;

      const a = Math.atan2(p.ay, p.ax);

      for (let i = 0; i < w.count; i++) {
        const b = a + (i - (w.count - 1) / 2) * .16;

        r.bullets.push({
          x: p.x,
          y: p.y,
          vx: Math.cos(b) * w.speed,
          vy: Math.sin(b) * w.speed,
          owner: p.id,
          team: p.team,
          damage: w.damage * (1 + r.settings.skill * .04),
          life: 1.5,
          weapon: p.weapon
        });
      }
    }

    // COLLECT LOOT

    for (const d of r.drops) {
      if (
        !d.used &&
        Math.hypot(p.x - d.x, p.y - d.y) < 24
      ) {
        if (d.kind === -1) {
          p.hp = Math.min(
            r.settings.hp + r.settings.skill * 5,
            p.hp + 25
          );
        } else {
          p.weapon = d.kind;
        }

        d.used = true;
      }
    }
  }

  r.drops = r.drops.filter(d => !d.used);

  // SPAWN LOOT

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

        if (!blocked(r, x, y, 24))
          break;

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

  // PROJECTILES AND COLLISIONS

  for (const b of r.bullets) {
    const ox = b.x;
    const oy = b.y;

    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.life -= dt;

    if (crosses(r, ox, oy, b.x, b.y)) {
      b.life = 0;
      continue;
    }

    for (const p of r.players) {
      if (
        p.hp <= 0 ||
        p.id === b.owner ||
        (r.mode === 'teams' && p.team === b.team)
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
        p.hp = Math.max(0, p.hp - b.damage);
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

  const alive = r.players.filter(p => p.hp > 0);

  // SYNCHRONIZE GAME STATE

  broadcast(r, {
    type: 'snapshot',
    players: list(r),
    bullets: r.bullets.map(({
      x, y, weapon, vx, vy
    }) => ({
      x, y, weapon, vx, vy
    })),
    drops: r.drops,
    zone
  });

  // DETERMINE WINNER

  if (
    alive.length <= 1 ||
    (
      r.mode === 'teams' &&
      new Set(alive.map(p => p.team)).size <= 1
    )
  ) {
    r.running = false;
    r.finished = true;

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

// WEBSOCKET CONNECTION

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

      if (!d || typeof d !== 'object')
        return;

      const now = Date.now();

      if (now - last < 15)
        return;

      last = now;

      const r = rooms.get(s.room);
      const p = r?.players.find(
        p => p.socket === s
      );

      const error = message => send(s, {
        type: 'error',
        message
      });

      switch (d.type) {

        // CREATE PRIVATE LOBBY

        case 'create_lobby': {
          if (rooms.size >= 100)
            return error('Server full');

          const mode = d.mode === 'teams'
            ? 'teams'
            : 'ffa';

          const max = number(d.maxPlayers, 4, 2, 8);

          if (mode === 'teams' && max % 2)
            return error('Even player count required');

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

        // JOIN PRIVATE LOBBY

        case 'join_lobby': {
          const n = rooms.get(
            String(d.code).trim().toUpperCase()
          );

          if (
            !n ||
            n.public ||
            n.running ||
            n.players.length >= n.max
          )
            return error('Lobby unavailable');

          if (n === r) return;

          leave(s);
          add(s, n, d.name, d.hero);

          break;
        }

        case 'leave_lobby':
          leave(s);
          break;

        // HERO SELECTION

        case 'hero':
          if (r && !r.running && p) {
            p.hero = hero(d.hero);
            update(r);
          }
          break;

        // PUBLIC MATCHMAKING

        case 'quick_match': {
          const mode = d.mode === 'teams'
            ? 'teams'
            : 'ffa';

          const max = number(
            d.maxPlayers, 4, 2, 8
          );

          if (mode === 'teams' && max % 2)
            return error('Even player count required');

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
            v.players.length < max
          );

          if (!n) {
            if (rooms.size >= 100)
              return error('Server full');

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

          add(s, n, d.name, d.hero);

          if (n.players.length === max)
            start(n);

          break;
        }

        // LOBBY SETTINGS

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

        // TEAM SELECTION

        case 'team':
          if (
            r &&
            !r.public &&
            !r.running &&
            r.mode === 'teams' &&
            p
          ) {
            p.team = number(d.team, 0, 0, 1);
            update(r);
          }
          break;

        // START PRIVATE MATCH

        case 'start':
          if (
            r &&
            !r.public &&
            !r.running &&
            r.players[0] === p
          ) {
            if (r.players.length < 2)
              return error('Need two players');

            if (
              r.mode === 'teams' &&
              r.players.filter(p => p.team === 0).length !==
              r.players.filter(p => p.team === 1).length
            )
              return error('Teams must be equal');

            start(r);
          }
          break;

        // PLAYER INPUT

        case 'input':
          if (r?.running && p) {
            for (const k of [
              'dx', 'dy', 'ax', 'ay'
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

            if (Math.abs(p.ax) > .05)
              p.face = Math.sign(p.ax);
            else if (Math.abs(p.dx) > .05)
              p.face = Math.sign(p.dx);

            p.last = now;
          }
          break;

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

// 20 SERVER TICKS PER SECOND

setInterval(() => {
  for (const r of rooms.values())
    tick(r, .05);
}, 50);

// START RENDER SERVER

server.listen(
  process.env.PORT || 3000,
  '0.0.0.0'
);
