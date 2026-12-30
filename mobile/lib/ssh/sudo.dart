// sudo in the Run tab. Run sends a command without a terminal, so sudo has
// nowhere to ask for a password. When a command uses sudo, it is wrapped so
// that sudo's credentials are checked first: passwordless sudo just works;
// otherwise the phone asks for the password and sends it on the command's
// input, where the shell reads it into a variable (never onto a command
// line, so it does not show in the process list) and gives it to `sudo -v`.
// The command itself then runs with sudo's cached credentials.

const sudoMark = '@@hostdeck-sudo@@';

/// Exit code of the wrapper when sudo needs a (different) password.
const sudoExitCode = 97;

final usesSudo = RegExp(r'(^|[;&|(`\s])sudo(\s|$)');

/// [command] wrapped for sudo. With [password], the caller writes the
/// password and a newline to the command's input first.
String withSudo(String command, {required bool password}) => [
      if (password) 'IFS= read -r __hd_pw || __hd_pw=""',
      'if ! sudo -n true 2>/dev/null; then',
      if (password) ...[
        '  if ! __hd_err=\$(printf \'%s\\n\' "\$__hd_pw" | sudo -S -p \'\' -v 2>&1); then',
        '    unset __hd_pw; printf \'%s%s\\n\' \'$sudoMark\' "\$__hd_err" >&2; exit $sudoExitCode',
        '  fi',
      ] else ...[
        "  command -v sudo >/dev/null 2>&1 || { echo '${sudoMark}sudo: not found' >&2; exit $sudoExitCode; }",
        "  echo '$sudoMark' >&2; exit $sudoExitCode",
      ],
      'fi',
      if (password) 'unset __hd_pw',
      command,
      // A command after it stops the shell from exec'ing the last one, which
      // would give sudo a different parent and lose the cached credentials.
      'exit \$?',
    ].join('\n');

/// What a failed sudo check means.
enum SudoProblem { needsPassword, notAllowed, missing }

/// Reads the wrapper's failure from stderr; null when sudo was fine.
SudoProblem? sudoProblem(String stderr, int? exitCode) {
  if (exitCode != sudoExitCode) return null;
  final i = stderr.indexOf(sudoMark);
  if (i < 0) return null;
  final detail = stderr.substring(i + sudoMark.length).toLowerCase();
  if (detail.contains('sudo: not found') || detail.contains('command not found')) return SudoProblem.missing;
  if (detail.contains('not in the sudoers') || detail.contains('not allowed to') || detail.contains('may not run sudo')) {
    return SudoProblem.notAllowed;
  }
  return SudoProblem.needsPassword;
}

/// Output without the wrapper's marker line.
String withoutSudoMark(String text) => text.replaceAll(RegExp('${RegExp.escape(sudoMark)}[^\n]*\n?'), '');
