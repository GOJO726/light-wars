# Light Wars - camera + gyro laser tag (no AR)

Browser laser tag for two phones. The camera is your view, the gyro aims, the arena is holographic.

- `server.js` - static file server + room/authority server over WebSocket (rooms, hits, HP, respawn, match timer)
- `public/` - the game client (three.js, no build step)
- `test/proto.js` - headless two-client protocol test (`npm i && node test/proto.js`)

Run locally: `npm install && npm start` -> http://localhost:8080
