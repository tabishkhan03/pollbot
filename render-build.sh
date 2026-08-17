#!/usr/bin/env bash
#
# Render build command. Without Docker, Puppeteer's Chromium has to be handled
# explicitly: Render does not deploy $HOME/.cache, which is where Puppeteer
# installs the browser by default, so PUPPETEER_CACHE_DIR must point somewhere
# inside the project directory (set in render.yaml).
#
set -o errexit

npm ci --omit=dev

# XDG_CACHE_HOME is Render's build cache and does persist between builds.
# Shuttling the browser through it turns a ~150MB download into a copy.
if [[ -n "${PUPPETEER_CACHE_DIR:-}" && -n "${XDG_CACHE_HOME:-}" ]]; then
    if [[ ! -d "$PUPPETEER_CACHE_DIR" ]]; then
        echo "Restoring Puppeteer cache from build cache..."
        cp -R "$XDG_CACHE_HOME/puppeteer" "$PUPPETEER_CACHE_DIR" 2>/dev/null || true
    else
        echo "Storing Puppeteer cache in build cache..."
        mkdir -p "$XDG_CACHE_HOME"
        cp -R "$PUPPETEER_CACHE_DIR" "$XDG_CACHE_HOME/puppeteer" 2>/dev/null || true
    fi
fi

echo "Build complete."
