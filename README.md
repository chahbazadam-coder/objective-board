# Objective board

A list of large, medium and small tasks. Click one and its notepad opens, double click and it pops out. One HTML file, no build step.

No tasks are in this repo. They live in `tasks.json` in a separate **private** repo, and every device syncs through it.

## Cloudflare version (the main one)

`cloud/worker.js` is the server: one Durable Object checks passwords, keeps each account's tasks apart, syncs open pages live, passes call setup for the voice jar, and gives each account a private link (`/mcp/...`) for its own assistant. The page in `cloud/public/index.html` is served straight from this repo, so a push updates it. A change to `cloud/worker.js` needs a new deploy (`npx wrangler deploy`). Calls between networks that block direct ones go through a Cloudflare TURN relay: its key is kept in the Worker secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`. Without them calls still try the direct way.

## GitHub-only version

1. Make this repo public, then go to Settings > Pages, choose "Deploy from a branch", `main`, `/ (root)`.
2. Create a private repo called `objective-board-data`.
3. Go to GitHub Settings > Developer settings > Personal access tokens > Fine-grained tokens and make a token:
   - Repository access: Only select repositories, `objective-board-data`
   - Permissions: Contents, Read and write
4. Open the site, paste the token, then make an account with a name, a logo and a password.
5. In another browser or on a phone, paste the token once and pick your account.

## Good to know

- Each account has its own tasks, password, logo and, if you like, its own AI key. The admin password opens every account.
- Everyone on one board shares its data repo, so this keeps accounts apart on screen but is not a wall between people who don't trust each other. For that, connect a separate data repo.
- The token, AI keys and offline copies are encrypted in the browser. Short passwords are allowed, but weak.
- After you use an account it opens without its password for an hour. Five minutes away takes you back to the droplets. **Lock** ends that at once.
- When the token expires, the board offers to take a new one.
- If two browsers edit the same task at once, the latest edit wins. Older versions are in the data repo's history.

## People and music

- A droplet is in full colour while that person has the site open anywhere, gray when not. Click someone else's droplet to nudge them: their page plays a drop.
- The speaker at the top right has two switches: brown noise (one recording kept on the server) and a shuffle of MP3s. Songs are stored on the server and only play in browsers that have signed in.
- While you are in the voice jar, a baby of your droplet keeps your place on the loop and a small jar sits beside your name. Click the big jar for games between two people in the call: Ping pong, Bowling, Jar toss and Puddle. Alone, they are practice.
- The timer beside the speaker runs for 60, 90 or 120 minutes and ends with puddle sounds.
