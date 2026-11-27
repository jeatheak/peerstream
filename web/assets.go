package web

import "embed"

//go:embed index.html style.css app.js diagnostics.mjs recovery.mjs media.mjs performance.mjs sharing.mjs latency.mjs speedtest.mjs tools.mjs group.mjs changelog.mjs icons/* branding/*
var Assets embed.FS
