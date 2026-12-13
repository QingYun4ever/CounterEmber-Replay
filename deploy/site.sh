#!/bin/sh
# Install or update the public download site (site/) on a VPS:  SSH_OPTS="..." deploy/site.sh root@host <publish key .pub>
# Touches only /opt/replay-site, /var/lib/replay-site, /etc/systemd/system/replay-site.service and its two users.
set -eu
cd "$(dirname "$0")/.."
HOST=$1; PUB=$(cat "$2"); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/app"; cp -r site/. "$T/app/"
sed 's#url(/fonts/#url(/static/#g' web/static/app.css > "$T/app/public/app.css"
for w in 400 600; do cp node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-$w-normal.woff2 "$T/app/public/"; done
cp deploy/replay-site.service "$T/"
tar -C "$T" -cz . | ssh ${SSH_OPTS:-} "$HOST" "PUB='$PUB' sh -c '
set -eu
T=\$(mktemp -d); tar -C \$T -xz --no-same-owner
id replaysite >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin replaysite
id replaypub >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/replaypub --shell /bin/sh replaypub
mkdir -p /opt/replay-site
V=v24.22.1
if [ \"\$(/opt/replay-site/node -v 2>/dev/null)\" != \$V ]; then
  F=node-\$V-linux-x64.tar.xz; cd \$T
  curl -fsSLO https://nodejs.org/dist/\$V/\$F; curl -fsSL https://nodejs.org/dist/\$V/SHASUMS256.txt | grep \" \$F\\\$\" | sha256sum -c -
  tar -xJf \$F --strip-components=2 node-\$V-linux-x64/bin/node; install -m 755 node /opt/replay-site/node.new; mv /opt/replay-site/node.new /opt/replay-site/node; cd /
fi
rm -rf /opt/replay-site/app.new; cp -r \$T/app /opt/replay-site/app.new; chown -R root:root /opt/replay-site; chmod -R u=rwX,go=rX /opt/replay-site
rm -rf /opt/replay-site/app; mv /opt/replay-site/app.new /opt/replay-site/app
install -d -o replaypub -g replaypub -m 755 /var/lib/replay-site /var/lib/replay-site/meta /var/lib/replay-site/body /var/lib/replay-site/packs /var/lib/replay-site/tmp
install -d -o root -g replaypub -m 750 /var/lib/replaypub /var/lib/replaypub/.ssh
echo \"restrict,command=\\\"/opt/replay-site/node /opt/replay-site/app/recv.js\\\" \$PUB\" > /var/lib/replaypub/.ssh/authorized_keys
chown root:replaypub /var/lib/replaypub/.ssh/authorized_keys; chmod 640 /var/lib/replaypub/.ssh/authorized_keys
install -m 644 \$T/replay-site.service /etc/systemd/system/; systemctl daemon-reload; systemctl enable -q replay-site; systemctl restart replay-site
rm -rf \$T; sleep 1; systemctl is-active replay-site'"
