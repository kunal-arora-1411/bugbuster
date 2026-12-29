# Deploying to the server

`.github/workflows/deploy.yml` builds `main` after CI passes and sends it to the server, which runs
`bugbuster-deploy.sh`: it unpacks the release, installs the production dependencies, switches
`/opt/bugbuster/current` to it, restarts the PM2 processes and checks both answer. If they do not, it
goes back to the previous release and the workflow fails.

On the server:

| What               | Where                                                                 |
| ------------------ | --------------------------------------------------------------------- |
| Releases           | `/opt/bugbuster/releases` (the last three), `/opt/bugbuster/current`  |
| Settings, secrets  | `/etc/bugbuster/backend.env`, then `pm2 restart bugbuster-backend` |
| Processes | PM2, as `ubuntu`: `bugbuster-backend` (port 8080), `bugbuster-landing` (port 3100) |
| Process settings | `/etc/bugbuster/ecosystem.config.cjs`, a copy of the one here |
| Firewall | `bugbuster-firewall.service`: port 8080 only answers to nginx |
| Logs               | `pm2 logs bugbuster-backend`                                     |
| Sites              | `/etc/nginx/sites-available/bugbuster.app`                            |

A deploy never changes the settings, the process settings or nginx. Add a new setting to `backend.env`
before merging the code that needs it.

## Changing the deploy script or process settings

The server uses its own copies, so that a push cannot change what runs as root:

```bash
sudo install -m 755 bugbuster-deploy.sh /usr/local/sbin/bugbuster-deploy
sudo install -m 644 ecosystem.config.cjs /etc/bugbuster/ecosystem.config.cjs
```

## Going back by hand

```bash
ls /opt/bugbuster/releases
sudo ln -sfn /opt/bugbuster/releases/<release> /opt/bugbuster/current
pm2 restart bugbuster-backend bugbuster-landing
```

The next deploy of `main` replaces it, so revert the change on `main` too.
