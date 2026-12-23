# Bowling photo & video drop box

Cloudflare Worker `raavanaa-bowling-photos` (account of the club, workers.dev).
Members open the link shared in WhatsApp (`/?c=<club code>`), sign up once with name + email (stored in R2 `signups/`, phone keeps a signed pass), then add photos/videos.
Files go to the private R2 bucket `raavanaa-bowling-photos` under `inbox/<name>/<size>-<file>`.
Nothing is public. `/admin?k=<admin key>` lists everything for checking before anything goes on the site.

Bindings: `BUCKET` (R2), `CLUB_CODE` and `ADMIN_KEY` (secrets), `OPEN` ("0" closes uploads).
Pictures for the page and the WhatsApp preview: `img/upload/hero.jpg`, `img/upload/og.jpg`.
