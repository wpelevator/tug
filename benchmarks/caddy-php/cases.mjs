export const cases = {
  direct: { stack: 'direct', target: 'nginx', services: ['nginx', 'php'], workload: 'php' },
  proxy: { stack: 'proxy', target: 'caddy', services: ['caddy', 'nginx', 'php'], workload: 'php' },
  'caddy-php': { stack: 'caddy-php', target: 'caddy', services: ['caddy', 'php'], workload: 'php' },
  frankenphp: {
    stack: 'frankenphp',
    target: 'frankenphp',
    services: ['frankenphp'],
    workload: 'php',
  },
  'frankenphp-worker': {
    stack: 'frankenphp',
    target: 'frankenphp-worker',
    services: ['frankenphp-worker'],
    workload: 'php',
  },
  'boot-fpm': {
    stack: 'boot',
    target: 'nginx',
    services: ['nginx', 'php'],
    workload: 'boot',
  },
  'boot-frankenphp': {
    stack: 'boot',
    target: 'frankenphp',
    services: ['frankenphp'],
    workload: 'boot',
  },
  'boot-frankenphp-worker': {
    stack: 'boot',
    target: 'frankenphp-worker',
    services: ['frankenphp-worker'],
    workload: 'boot',
  },
  'static-nginx': { stack: 'static', target: 'nginx', services: ['nginx'], workload: 'static' },
  'static-proxy': {
    stack: 'static',
    target: 'caddy',
    services: ['caddy', 'nginx'],
    workload: 'static',
  },
  'static-caddy': {
    stack: 'static',
    target: 'caddy-direct',
    services: ['caddy-direct'],
    workload: 'static',
  },
};
