// Server health: uptime, load, memory and root disk, read with one command.
// Same command and parsing as the desktop app (src/main/health.js).
import 'dart:convert';

const _sep = '@@hostdeck@@';

final healthCommand = [
  'cat /proc/uptime 2>/dev/null',
  "echo '$_sep'",
  'cat /proc/loadavg 2>/dev/null',
  "echo '$_sep'",
  'nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null',
  "echo '$_sep'",
  "grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null",
  "echo '$_sep'",
  'df -Pk / 2>/dev/null | tail -n 1',
].join('; ');

class Usage {
  const Usage({required this.total, required this.used, required this.percent, this.mount});
  final int total;
  final int used;
  final int percent;
  final String? mount;
}

class Health {
  const Health({this.uptimeSec, this.load, this.cpus, this.memory, this.disk});

  final int? uptimeSec;
  final List<double>? load;
  final int? cpus;
  final Usage? memory;
  final Usage? disk;

  bool get isEmpty => uptimeSec == null && load == null && memory == null && disk == null;

  /// Parse the output of [healthCommand].
  factory Health.parse(String output) {
    final parts = output.split(_sep).map((p) => p.trim()).toList();
    String part(int i) => i < parts.length ? parts[i] : '';

    int? uptime;
    final up = double.tryParse(part(0).split(RegExp(r'\s+')).first);
    if (up != null && up >= 0) uptime = up.floor();

    List<double>? load;
    final loads = part(1).split(RegExp(r'\s+')).take(3).map(double.tryParse).toList();
    if (loads.length == 3 && loads.every((n) => n != null)) load = loads.cast<double>();

    final cpus = int.tryParse(part(2));

    final mem = <String, int>{};
    for (final line in part(3).split('\n')) {
      final m = RegExp(r'^(\w+):\s+(\d+)\s*kB').firstMatch(line);
      if (m != null) mem[m.group(1)!] = int.parse(m.group(2)!) * 1024;
    }
    Usage? memory;
    final total = mem['MemTotal'];
    if (total != null && total > 0) {
      final available = mem['MemAvailable'] ??
          (mem['MemFree'] ?? 0) + (mem['Buffers'] ?? 0) + (mem['Cached'] ?? 0) + (mem['SReclaimable'] ?? 0);
      final used = (total - (available < total ? available : total)).clamp(0, total).toInt();
      memory = Usage(total: total, used: used, percent: (used * 100 / total).round());
    }

    Usage? disk;
    final d = part(4).split(RegExp(r'\s+'));
    if (d.length >= 6) {
      final t = int.tryParse(d[1]);
      final u = int.tryParse(d[2]);
      final a = int.tryParse(d[3]);
      if (t != null && t > 0 && u != null && a != null) {
        final sum = u + a;
        disk = Usage(total: t * 1024, used: u * 1024, percent: (u * 100 / (sum == 0 ? 1 : sum)).ceil(), mount: d.sublist(5).join(' '));
      }
    }
    return Health(uptimeSec: uptime, load: load, cpus: cpus != null && cpus > 0 ? cpus : null, memory: memory, disk: disk);
  }

  /// Parse the JSON from a computer's `hostdeck:health`.
  factory Health.fromAgentJson(String text) {
    final j = jsonDecode(text) as Map<String, dynamic>;
    Usage? usage(Object? v) {
      if (v is! Map) return null;
      final total = (v['total'] as num?)?.toInt();
      final used = (v['used'] as num?)?.toInt();
      final percent = (v['percent'] as num?)?.toInt();
      if (total == null || used == null || percent == null) return null;
      return Usage(total: total, used: used, percent: percent, mount: v['mount'] as String?);
    }

    final load = (j['load'] as List?)?.map((e) => (e as num).toDouble()).toList();
    return Health(
      uptimeSec: (j['uptimeSec'] as num?)?.toInt(),
      load: load != null && load.length == 3 ? load : null,
      cpus: (j['cpus'] as num?)?.toInt(),
      memory: usage(j['memory']),
      disk: usage(j['disk']),
    );
  }
}

String formatBytes(int n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var v = n.toDouble();
  var i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return i == 0 ? '$n B' : '${v.toStringAsFixed(v >= 100 ? 0 : 1)} ${units[i]}';
}

String formatUptime(int sec) {
  final d = sec ~/ 86400;
  final h = (sec % 86400) ~/ 3600;
  final m = (sec % 3600) ~/ 60;
  if (d > 0) return '${d}d ${h}h';
  if (h > 0) return '${h}h ${m}m';
  return '${m}m';
}
