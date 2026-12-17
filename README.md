# dasarivamsikrishna07.github.io

Personal portfolio of **Vamsi Krishna Dasari**, AI engineer. Live at **https://dasarivamsikrishna07.github.io/**

About, skills, projects, creative lab, experience, resume and contact, on one page. Behind it is a snowy mountain
valley at first light, rendered live with WebGL (Three.js): snow falls, settles along the bottom of the window,
and can be scooped away with a click or a drag.

- Plain HTML, CSS and JavaScript. No build step. Three.js is loaded from a CDN.
- The mountains, their lighting and the trees are generated once, in a Web Worker; each frame the GPU only
  shades the terrain and moves the snowflakes. Resolution drops on its own if frames run long.
- A still of the scene shows instantly while the live one loads, and stays if WebGL is unavailable.
- Respects `prefers-reduced-motion`, and the header has a pause button for the animation.

| File | What it does |
|---|---|
| `js/terrain-worker.js` | Builds the terrain, baked light (ambient occlusion, soft sun shadows), detail noise and tree positions |
| `js/scene.js` | Sky, terrain, pines, snowfall, the scroll-driven camera and light (blue hour to sunrise) |
| `js/drift.js` | The snow drift along the bottom of the window, and scooping it |

Run locally: `python -m http.server` in this folder, then open http://localhost:8000.
