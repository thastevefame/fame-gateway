'use strict';

/**
 * fame-gateway entry point.
 * Listens on PORT (default 3000). All secrets come from the environment.
 */

const http = require('node:http');
const { loadConfig } = require('./config');
const { createHandler } = require('./app');

const config = loadConfig();
const handler = createHandler({ config });

const server = http.createServer(handler);

server.listen(config.port, () => {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'gateway_started',
      service: 'fame-gateway',
      port: config.port,
      paperOnly: true,
      alpacaLocalUrl: config.alpacaLocalUrl,
      ndaxUpstream: config.ndaxBaseUrl || config.ndaxLocalUrl,
      ownerEmailsConfigured: config.ownerEmails.size,
      metaWebhookConfigured: Boolean(config.metaVerifyToken && config.metaAppSecret),
    })
  );
});

module.exports = server;
