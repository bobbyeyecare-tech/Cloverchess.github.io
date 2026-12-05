# CloverChess (with backend)

public/index.html              the game
netlify/functions/api.mjs      the backend (accounts, friends, duels, live games, history)
package.json, netlify.toml     config

## Deploy (Netlify)
Drag-and-drop does NOT install the backend's dependency, so use one of these:

A) GitHub: put this whole folder in a GitHub repo -> Netlify > Add new site > Import from Git -> Deploy.
B) CLI:    npm i -g netlify-cli && netlify login && netlify deploy --prod   (run inside this folder)

IMPORTANT: right after the first deploy, register the username "Clover" yourself.
The first person to register that name becomes the DEV/admin.
Old accounts saved in your browser are not moved over; everyone registers once on the server.
