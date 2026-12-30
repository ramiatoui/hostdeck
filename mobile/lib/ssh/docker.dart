// Docker on a server: containers with state, health and resource use, read
// with one command. Same command and parsing as the desktop app
// (src/main/docker.js). Uses `sudo -n docker` when the SSH user is not in
// the docker group but may run it without a password.
import 'dart:convert';

const _mark = '@@hostdeck-docker@@';

final dockerCommand = [
  'D=""',
  'if command -v docker >/dev/null 2>&1; then',
  '  if docker ps -q >/dev/null 2>&1; then D="docker";',
  '  elif sudo -n docker ps -q >/dev/null 2>&1; then D="sudo -n docker";',
  '  else echo "${_mark}denied"; docker ps -q 2>&1 | head -n 3; fi',
  'else echo "${_mark}missing"; fi',
  'if [ -n "\$D" ]; then',
  '  echo "${_mark}mode \$D"',
  "  \$D ps -a --no-trunc --format '{{json .}}'",
  '  echo "${_mark}stats"',
  "  \$D stats --no-stream --format '{{json .}}' 2>/dev/null",
  'fi',
].join('\n');

String _q(String s) => "'${s.replaceAll("'", "'\\''")}'";

String _docker(String args) => 'if docker ps -q >/dev/null 2>&1; then D="docker"; else D="sudo -n docker"; fi; \$D $args';

/// Interactive shell inside a container: bash when it has one, else sh.
String containerShellCommand(String container) =>
    _docker("exec -it ${_q(container)} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'");

String containerLogsCommand(String container, {int lines = 300}) => _docker('logs --tail ${lines.clamp(10, 5000)} --timestamps ${_q(container)} 2>&1');

String containerActionCommand(String action, String container) {
  if (!const ['start', 'stop', 'restart'].contains(action)) throw ArgumentError('Unknown action $action');
  return _docker('$action ${_q(container)}');
}

class ContainerPort {
  const ContainerPort({required this.port, required this.proto, this.hostPort, this.hostIp = ''});
  final int port;
  final String proto;
  final int? hostPort;
  final String hostIp;
  bool get published => hostPort != null;
  String get label => hostPort == null || hostPort == port ? '$port' : '$hostPort→$port';
}

class ContainerUsage {
  const ContainerUsage({this.cpu, this.memPercent, this.memUsage = ''});
  final double? cpu;
  final double? memPercent;
  final String memUsage;

  /// "412MiB" from "412MiB / 3.82GiB".
  String get memUsed => memUsage.split('/').first.trim();
}

class DockerContainer {
  const DockerContainer({
    required this.id,
    required this.name,
    required this.image,
    required this.state,
    required this.status,
    required this.health,
    required this.ports,
    required this.project,
    required this.service,
    required this.workingDir,
    this.usage,
  });

  final String id;
  final String name;
  final String image;
  final String state;
  final String status;

  /// 'healthy', 'unhealthy', 'starting' or ''.
  final String health;
  final List<ContainerPort> ports;
  final String project;
  final String service;
  final String workingDir;
  final ContainerUsage? usage;

  bool get running => state == 'running';
  String get title => project.isNotEmpty && service.isNotEmpty ? service : name;
  String get statusText => status.replaceAll(RegExp(r'\s*\((healthy|unhealthy|health: starting)\)', caseSensitive: false), '');
}

class DockerResult {
  const DockerResult({required this.status, this.mode = '', this.message = '', this.detail = '', this.containers = const []});

  /// 'ok', 'missing' or 'denied'.
  final String status;
  final String mode;
  final String message;
  final String detail;
  final List<DockerContainer> containers;

  bool get ok => status == 'ok';
}

String _label(String labels, String key) {
  final m = RegExp('(?:^|,)${RegExp.escape(key)}=([^,]*)').firstMatch(labels);
  return m?.group(1) ?? '';
}

double? _percent(Object? v) => double.tryParse('${v ?? ''}'.replaceAll('%', '').trim());

List<ContainerPort> parsePorts(String text) {
  final out = <ContainerPort>[];
  final seen = <String>{};
  for (final raw in text.split(',')) {
    final part = raw.trim();
    if (part.isEmpty) continue;
    final m = RegExp(r'^(?:([\d.]+|\[?[:\da-fA-F]*\]?):)?(\d+)(?:-\d+)?->(\d+)(?:-\d+)?/(\w+)$').firstMatch(part);
    if (m != null) {
      final key = '${m.group(2)}>${m.group(3)}/${m.group(4)}';
      if (!seen.add(key)) continue;
      out.add(ContainerPort(
        hostIp: (m.group(1) ?? '').replaceAll(RegExp(r'^\[|\]$'), ''),
        hostPort: int.parse(m.group(2)!),
        port: int.parse(m.group(3)!),
        proto: m.group(4)!.toLowerCase(),
      ));
      continue;
    }
    final e = RegExp(r'^(\d+)(?:-\d+)?/(\w+)$').firstMatch(part);
    if (e != null && seen.add('-${e.group(1)}/${e.group(2)}')) {
      out.add(ContainerPort(port: int.parse(e.group(1)!), proto: e.group(2)!.toLowerCase()));
    }
  }
  return out;
}

DockerResult parseDocker(String text) {
  if (text.contains('${_mark}missing')) {
    return const DockerResult(status: 'missing', message: 'Docker is not installed on this server, or not on the PATH of your SSH user.');
  }
  if (text.contains('${_mark}denied')) {
    final detail = text.split('${_mark}denied').last.trim().split('\n').first;
    return DockerResult(
      status: 'denied',
      message: 'Your SSH user may not use Docker. Add it to the docker group (sudo usermod -aG docker \$USER, then sign in again), or allow sudo docker without a password.',
      detail: detail,
    );
  }
  final mode = RegExp('${RegExp.escape(_mark)}mode (.*)').firstMatch(text)?.group(1)?.trim() ?? 'docker';
  final parts = text.split('${_mark}stats');
  final stats = <String, ContainerUsage>{};
  if (parts.length > 1) {
    for (final line in parts[1].split('\n')) {
      final t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        final s = jsonDecode(t) as Map<String, dynamic>;
        final u = ContainerUsage(cpu: _percent(s['CPUPerc']), memPercent: _percent(s['MemPerc']), memUsage: (s['MemUsage'] as String?) ?? '');
        if (s['Name'] is String) stats[s['Name'] as String] = u;
        if (s['ID'] is String) stats[(s['ID'] as String).substring(0, (s['ID'] as String).length.clamp(0, 12))] = u;
      } catch (_) {}
    }
  }
  final containers = <DockerContainer>[];
  for (final line in parts.first.split('\n')) {
    final t = line.trim();
    if (!t.startsWith('{')) continue;
    Map<String, dynamic> c;
    try {
      c = jsonDecode(t) as Map<String, dynamic>;
    } catch (_) {
      continue;
    }
    final name = ('${c['Names'] ?? ''}').split(',').first;
    final id = '${c['ID'] ?? ''}';
    final status = '${c['Status'] ?? ''}';
    final labels = '${c['Labels'] ?? ''}';
    final hm = RegExp(r'\((healthy|unhealthy|health: starting)\)', caseSensitive: false).firstMatch(status);
    var state = '${c['State'] ?? ''}'.toLowerCase();
    if (state.isEmpty) state = status.toLowerCase().startsWith('up') ? 'running' : 'exited';
    containers.add(DockerContainer(
      id: id,
      name: name,
      image: '${c['Image'] ?? ''}',
      state: state,
      status: status,
      health: hm == null ? '' : (hm.group(1)!.toLowerCase() == 'health: starting' ? 'starting' : hm.group(1)!.toLowerCase()),
      ports: parsePorts('${c['Ports'] ?? ''}'),
      project: _label(labels, 'com.docker.compose.project'),
      service: _label(labels, 'com.docker.compose.service'),
      workingDir: _label(labels, 'com.docker.compose.project.working_dir'),
      usage: stats[name] ?? stats[id.substring(0, id.length.clamp(0, 12))],
    ));
  }
  int order(DockerContainer c) => c.running ? 0 : (c.state == 'restarting' ? 1 : 2);
  containers.sort((a, b) {
    final p = a.project.compareTo(b.project);
    if (p != 0) return p;
    final o = order(a) - order(b);
    if (o != 0) return o;
    return a.name.compareTo(b.name);
  });
  return DockerResult(status: 'ok', mode: mode, containers: containers);
}
