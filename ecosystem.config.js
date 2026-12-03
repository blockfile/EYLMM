// PM2 process file: starts ELYMM's three processes with one command:
//
//   pm2 start ecosystem.config.js
//
// `cwd` is this file's folder, so every process loads the .env next to it, in /var/www/elymm or on
// a laptop alike.
//
// exec_mode is fork, NOT cluster, and instances is 1, for all three. One agent per token: a second
// one is refused by the MongoDB lease and would only crash-loop. The API's stream caps and rate
// limits are per process, so one API process keeps them exact.
//
// The logs carry their own timestamps, so `time` is left off.
const base = {
  cwd: __dirname,
  exec_mode: 'fork',
  instances: 1,
  autorestart: true,
  // A crash loop is almost always a bad .env or an unreachable database; spacing the restarts out
  // stops a refused start from using up PM2's restarts in seconds (README "Running").
  restart_delay: 10000,
};

module.exports = {
  apps: [
    { ...base, name: 'elymm-api', script: 'server.js' },
    // On SIGINT the agent finishes its tick (which may be waiting for a live receipt), then gives
    // its lock back. PM2's default 1.6 s would kill it first and leave the lease to expire.
    { ...base, name: 'elymm-agent', script: 'agent.js', kill_timeout: 200000 },
    // Optional. On SIGINT the learner finishes the step it is on (a replay step can take minutes),
    // then gives its lock back.
    { ...base, name: 'elymm-learner', script: 'learner.js', kill_timeout: 300000 },
  ],
};
