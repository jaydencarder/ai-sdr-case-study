// PM2 app declaration for the Auxo SDR v2 research service (Phase 2)
// Source: https://pm2.keymetrics.io/docs/usage/application-declaration/

module.exports = {
  apps: [{
    name: 'research-service',
    script: './index.js',
    cwd: '/opt/research-service',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_restarts: 10,
    restart_delay: 4000,
    max_memory_restart: '1024M',
    env: {
      NODE_ENV: 'production',
      PORT: 8787
    },
    error_file: '/var/log/pm2/research-service.err.log',
    out_file: '/var/log/pm2/research-service.out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z'
  }]
};
