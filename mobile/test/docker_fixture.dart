// Sample `docker ps` / `docker stats` output for tests and screenshots,
// in the shape that dockerCommand prints.
import 'dart:convert';

const _m = '@@hostdeck-docker@@';

String dockerSample() {
  Map<String, String> c(String name, String image, String state, String status, String ports, String project, String service) => {
        'ID': '${name.hashCode.toRadixString(16).padLeft(12, '0')}0000',
        'Names': name,
        'Image': image,
        'State': state,
        'Status': status,
        'Ports': ports,
        'Labels': project.isEmpty
            ? ''
            : 'com.docker.compose.project=$project,com.docker.compose.service=$service,com.docker.compose.project.working_dir=/srv/$project,com.docker.compose.project.config_files=/srv/$project/compose.yml,/srv/$project/compose.prod.yml',
      };
  final ps = [
    c('shop-web-1', 'nginx:1.27', 'running', 'Up 3 days (healthy)', '0.0.0.0:80->80/tcp, :::80->80/tcp, 0.0.0.0:443->443/tcp', 'shop', 'web'),
    c('shop-api-1', 'ghcr.io/acme/shop-api:2.4.1', 'running', 'Up 3 days (healthy)', '127.0.0.1:3000->3000/tcp', 'shop', 'api'),
    c('shop-db-1', 'postgres:16', 'running', 'Up 3 days (unhealthy)', '5432/tcp', 'shop', 'db'),
    c('shop-cache-1', 'redis:7-alpine', 'running', 'Up 3 days', '6379/tcp', 'shop', 'cache'),
    c('uptime-kuma', 'louislam/uptime-kuma:1', 'running', 'Up 12 days (healthy)', '0.0.0.0:3001->3001/tcp', '', ''),
    c('nightly-backup', 'restic/restic:0.17', 'exited', 'Exited (0) 9 hours ago', '', '', ''),
  ];
  Map<String, String> s(String name, String cpu, String mem, String memPct) =>
      {'Name': name, 'CPUPerc': cpu, 'MemUsage': mem, 'MemPerc': memPct, 'NetIO': '1MB / 2MB', 'BlockIO': '0B / 0B', 'PIDs': '5'};
  final stats = [
    s('shop-web-1', '0.42%', '18.2MiB / 3.84GiB', '0.46%'),
    s('shop-api-1', '6.10%', '412MiB / 3.84GiB', '10.48%'),
    s('shop-db-1', '2.35%', '3.11GiB / 3.84GiB', '81.02%'),
    s('shop-cache-1', '0.31%', '9.4MiB / 3.84GiB', '0.24%'),
    s('uptime-kuma', '1.05%', '96MiB / 3.84GiB', '2.44%'),
  ];
  return '${_m}mode docker\n${ps.map(jsonEncode).join('\n')}\n${_m}stats\n${stats.map(jsonEncode).join('\n')}\n';
}
