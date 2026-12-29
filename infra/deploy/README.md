# Deploying to the server

`.github/workflows/deploy.yml` builds `main` after CI passes and sends it to the server, which runs
`bugbuster-deploy.sh`: it unpacks the release, installs the production dependencies, switches
`/opt/bugbuster/current` to it, restarts the services and checks both answer. If they do not, it
goes back to the previous release and the workflow fails.

On the server:

| What               | Where                                                                 |
| ------------------ | --------------------------------------------------------------------- |
| Releases           | `/opt/bugbuster/releases` (the last three), `/opt/bugbuster/current`  |
| Settings, secrets  | `/etc/bugbuster/backend.env`, then `systemctl restart bugbuster-backend` |
| Services           | `bugbuster-backend` (port 8080), `bugbuster-landing` (port 3100)      |
| Logs               | `journalctl -u bugbuster-backend`                                     |
| Sites              | `/etc/nginx/sites-available/bugbuster.app`                            |

A deploy never changes the settings, the services or nginx. Add a new setting to `backend.env`
before merging the code that needs it.

## Changing the deploy script

The server uses its own copy, so that a push cannot change what runs as root:

```bash
sudo install -m 755 bugbuster-deploy.sh /usr/local/sbin/bugbuster-deploy
```

## Going back by hand

```bash
ls /opt/bugbuster/releases
sudo ln -sfn /opt/bugbuster/releases/<release> /opt/bugbuster/current
sudo systemctl restart bugbuster-backend bugbuster-landing
```

The next deploy of `main` replaces it, so revert the change on `main` too.
