module.exports = {
  apps: [
    {
      name: 'tug777-platform',
      script: 'npx',
      args: 'tsx server.ts',
      env: {
        NODE_ENV: 'production',
        PORT: process.env.PORT || 3000,
      },
      max_memory_restart: '900M',
      restart_delay: 2000,
    },
    {
      name: 'tug777-pocketbase',
      script: '/opt/tug777-standalone/pocketbase',
      args: `serve --http=127.0.0.1:${process.env.PB_PORT || 8090} --dir=/opt/tug777-standalone/pb_data`,
      autorestart: true,
      restart_delay: 2000,
    },
  ],
};
