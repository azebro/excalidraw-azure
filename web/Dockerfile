# Excalidraw frontend (kitsteam fork, Firebase-free, HTTP storage backend)
# built for SAME-ORIGIN deployment: the storage API (/api/v2) and the
# collaboration socket (/socket.io) are served from the same host as the SPA,
# so one Entra ID (Easy Auth) session cookie covers everything and the image
# is not tied to any particular domain.
#
# This nginx also routes /api/v2 and /socket.io to the backend container,
# which shares localhost with it inside the Container App.

ARG EXCALIDRAW_REPO=https://github.com/kitsteam/excalidraw.git
# kitsteam/excalidraw master @ 2026-03-07 ("Merge upstream prefixed files")
ARG EXCALIDRAW_REF=dfbfb94b162e4e389aed8f60dc0e0acf1539af71

FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be AS build
ARG EXCALIDRAW_REPO
ARG EXCALIDRAW_REF
WORKDIR /src
RUN git init -q \
 && git remote add origin "$EXCALIDRAW_REPO" \
 && git fetch -q --depth 1 origin "$EXCALIDRAW_REF" \
 && git checkout -q FETCH_HEAD

# Empty *_URL_PART_NAME disables kitsteam's "draw-backend.<domain>" hostname
# rewriting; empty base URLs yield relative paths (/api/v2/...), and "/"
# makes socket.io-client connect to the current origin.
ENV VITE_APP_STORAGE_BACKEND=http \
    VITE_APP_HTTP_STORAGE_BACKEND_URL_PART_NAME= \
    VITE_APP_HTTP_STORAGE_WS_URL_PART_NAME= \
    VITE_APP_HTTP_STORAGE_BACKEND_URL= \
    VITE_APP_BACKEND_V2_GET_URL= \
    VITE_APP_BACKEND_V2_POST_URL= \
    VITE_APP_WS_SERVER_URL=/ \
    VITE_APP_DISABLE_SENTRY=true \
    VITE_APP_ENABLE_TRACKING=false
RUN printf '%s\n' \
    'VITE_APP_STORAGE_BACKEND=http' \
    'VITE_APP_HTTP_STORAGE_BACKEND_URL_PART_NAME=' \
    'VITE_APP_HTTP_STORAGE_WS_URL_PART_NAME=' \
    'VITE_APP_HTTP_STORAGE_BACKEND_URL=' \
    'VITE_APP_BACKEND_V2_GET_URL=' \
    'VITE_APP_BACKEND_V2_POST_URL=' \
    'VITE_APP_WS_SERVER_URL=/' > .env.production.local

# Node 26 official images no longer bundle Yarn / Corepack; install Yarn 1
# explicitly so upstream's yarn.lock installs reproducibly with --frozen-lockfile.
RUN npm install -g yarn@1.22.22 --ignore-scripts --no-audit --no-fund

RUN yarn install --frozen-lockfile --network-timeout 600000

# The kitsteam fork renders its own German-language "kits" landing page
# (branding + kits terms of use) at "/" and the editor at "/app". Render the
# editor at "/" too. Patched in source (not an nginx redirect) because the
# PWA service worker serves index.html for navigations. Fails the build if
# upstream changes this line.
RUN sed -i 's|<Route path="/" element={<Start />} />|<Route path="/" element={<ExcalidrawApp />} />|' excalidraw-app/index.tsx \
 && grep -q '<Route path="/" element={<ExcalidrawApp />} />' excalidraw-app/index.tsx

# Don't register the PWA service worker: behind Easy Auth it could serve the
# cached app shell without a round-trip through sign-in, and intercept
# /.auth/login + /.auth/logout navigations (stale sessions, broken logout).
RUN sed -i '/^registerSW();$/d' excalidraw-app/index.tsx \
 && ! grep -q '^registerSW();' excalidraw-app/index.tsx

# "My drawings": per-user cloud library with autosave (backend /api/v2/me).
# New source files are copied in; the small integration diff (top-right
# trigger, main-menu item, mounting the component) must apply cleanly, so an
# upstream change to those spots fails the build instead of silently
# dropping the feature.
COPY cloud-drawings/excalidraw-app/ excalidraw-app/
COPY cloud-drawings/app-integration.patch /tmp/app-integration.patch
RUN git apply --verbose /tmp/app-integration.patch \
 && grep -q '<CloudDrawingsTrigger />' excalidraw-app/App.tsx \
 && grep -q '<CloudDrawingsMenuItem />' excalidraw-app/components/AppMainMenu.tsx \
 && grep -q 'adapter: CloudLibraryAdapter' excalidraw-app/App.tsx \
 && grep -q 'setAppTheme={setAppTheme}' excalidraw-app/App.tsx

ENV NODE_OPTIONS=--max-old-space-size=4096
# After building: verify no hostname rewriting leaked in, and replace /sw.js
# with upstream's self-unregistering worker as a backstop in case any
# browser ever had a worker registered there.
RUN yarn build:app:docker \
 && ! grep -rlq 'draw-backend' excalidraw-app/build/assets \
 && cp public/service-worker.js excalidraw-app/build/sw.js \
 && rm -f excalidraw-app/build/sw.js.map excalidraw-app/build/workbox-*.js*

FROM nginx/nginx-unprivileged:1.30-alpine@sha256:b9d79d7aac95e04034fa9db151ec63d82bf3f9dd5fdeca24407901e1e9ff8509
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/excalidraw-app/build /usr/share/nginx/html
EXPOSE 8080
