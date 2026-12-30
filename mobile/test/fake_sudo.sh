#!/bin/sh
# A stand-in for sudo in unit tests: the password is "s3cret pass", and a
# right password is remembered in $FAKE_SUDO_STAMP like sudo's timestamp.
case "$1" in
  -n) shift; [ -f "$FAKE_SUDO_STAMP" ] && exec "$@"; echo "sudo: a password is required" >&2; exit 1 ;;
  -S)
    IFS= read -r pw
    if [ "$pw" = "s3cret pass" ]; then : > "$FAKE_SUDO_STAMP"; exit 0; fi
    if [ "$pw" = "nobody" ]; then echo "tester is not in the sudoers file." >&2; exit 1; fi
    echo "Sorry, try again." >&2; exit 1 ;;
esac
[ -f "$FAKE_SUDO_STAMP" ] || { echo "sudo: a terminal is required to read the password" >&2; exit 1; }
echo "as root: $*"
