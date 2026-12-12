'use strict';
/* Windows build only (the Mac has mac-bridge.js): MIKU's window covered by other windows or on another virtual desktop.
   WebView2 still calls the page visible then (Chromium's own occlusion check is off, MainForm.cs InitWebView), so the
   host looks for itself and says so (windowVisibility, MainForm.cs CheckShown): the repeating decorations freeze and the
   progress loop stops, as when minimized, and start again as soon as any of the page shows. */
(() => {
  if (typeof Host === 'undefined' || !Host.real) return;
  Host.on('windowVisibility', d => {
    const visible = !d || d.visible !== false;
    if (typeof IdleFx !== 'undefined') IdleFx.setWindowVisible(visible);
    if (typeof App !== 'undefined') { App.uiVisible = visible; App.frame(); }
  });
})();
