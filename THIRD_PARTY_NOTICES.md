# Third-Party Notices

This repository incorporates or builds upon the following third-party open-source software:

## Excalidraw & Excalidraw Room

- `backend/src/collab.js` is a protocol-compatible port of
  [excalidraw/excalidraw-room](https://github.com/excalidraw/excalidraw-room)
  (as used by [kitsteam/excalidraw-room](https://github.com/kitsteam/excalidraw-room)).
- `web/Dockerfile` builds [kitsteam/excalidraw](https://github.com/kitsteam/excalidraw)
  (a fork of [excalidraw/excalidraw](https://github.com/excalidraw/excalidraw)) at
  image build time, and `web/cloud-drawings/app-integration.patch` patches its
  integration points.

All four upstream repositories are licensed under the MIT License:

```text
MIT License

Copyright (c) 2020 Excalidraw

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime and Build Dependencies

Additional third-party packages installed via npm (`backend/package-lock.json`,
`e2e/package.json`) and base container images referenced in `backend/Dockerfile`
and `web/Dockerfile` remain subject to their respective licenses.
