# Objective board

A list of large, medium and small tasks. Click one and its notepad opens, triple click and it pops out. One HTML file, no build step.

No tasks are in this repo. They live in `tasks.json` in a separate **private** repo, and every device syncs through it.

## Set it up

1. Make this repo public, then go to Settings > Pages, choose "Deploy from a branch", `main`, `/ (root)`.
2. Create a private repo called `objective-board-data`.
3. Go to GitHub Settings > Developer settings > Personal access tokens > Fine-grained tokens and make a token:
   - Repository access: Only select repositories, `objective-board-data`
   - Permissions: Contents, Read and write
4. Open the site, paste the token and choose a password.
5. For another device, press **Add device**, open the copied link there once and type the password.

## Good to know

- The token and the offline copy are encrypted with your password in each browser. Use a long password.
- If you forget the password, clear the site's data in your browser and connect again. The tasks stay in the data repo.
- When the token expires, make a new one, clear the site's data and connect again.
- If two devices edit the same task at once, the latest edit wins. Older versions are in the data repo's history.
