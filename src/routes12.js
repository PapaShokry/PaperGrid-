'use strict';
/**
 * Feature routes added from v1.2: versions, reminders, rules, naming, charts,
 * export, webhooks, the public API and backups. Each area lives in its own module.
 */
const { createShared } = require('./routes-shared');
const routesVersions = require('./routes-versions');
const routesReminders = require('./routes-reminders');
const routesRules = require('./routes-rules');
const routesNaming = require('./routes-naming');
const routesCharts = require('./routes-charts');
const routesExport = require('./routes-export');
const routesWebhooks = require('./routes-webhooks');
const routesPublicApi = require('./routes-public-api');
const routesBackup = require('./routes-backup');

function register(ctx) {
  const shared = createShared(ctx);
  const full = Object.assign({}, ctx, shared);
  routesVersions.register(full);
  routesReminders.register(full);
  routesRules.register(full);
  routesNaming.register(full);
  routesCharts.register(full);
  routesExport.register(full);
  routesWebhooks.register(full);
  routesPublicApi.register(full);
  routesBackup.register(full);
  ctx.hooks = shared.hooks;
}

module.exports = { register };
