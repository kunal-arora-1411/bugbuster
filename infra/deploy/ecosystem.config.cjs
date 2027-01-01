/* global module */
// The PM2 processes on the server. Installed as /etc/bugbuster/ecosystem.config.cjs.
// Node reads the backend's settings from backend.env itself, so PM2 never saves the secrets.
//
// PM2 runs `node` as a plain program (interpreter "none"). Its usual wrapper imports the script, so
// process.argv[1] is the wrapper, and the backend, which starts only when it is the file being run,
// would never listen.
const current = "/opt/bugbuster/current";
const shared = {
  exec_mode: "fork",
  instances: 1,
  script: "/usr/bin/node",
  interpreter: "none",
  restart_delay: 5000,
  time: true,
};

module.exports = {
  apps: [
    {
      ...shared,
      name: "bugbuster-backend",
      cwd: `${current}/packages/backend`,
      args: "--env-file=/etc/bugbuster/backend.env dist/index.js",
      max_memory_restart: "600M",
    },
    {
      ...shared,
      name: "bugbuster-landing",
      cwd: `${current}/landing-page`,
      args: "node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3100",
      env: { NODE_ENV: "production" },
      max_memory_restart: "400M",
    },
  ],
};
