'use strict';
// A DSP setting only being tried is never saved: "hold to hear the original" (compare) and a band soloed in the EQ
// (preview, which turns MIKU's own EQ off for the moment). While one plays, the stored setting is kept here and the
// settings file always gets that one, so a save in the meantime, or quitting or crashing while held, stores nothing of it.
// (Windows: MainForm.cs, _dspKept.)
class DspTrial {
  constructor() { this.kept = null; }

  /** The page's 'dsp' call: S.dsp becomes it. True when it is only a trial (then nothing is to be saved). */
  apply(S, a, defaults) {
    const cmp = !!(a && a.compare), trial = cmp || !!(a && a.preview);
    if (trial) this.kept = this.kept || S.dsp; else this.kept = null;
    S.dsp = Object.assign(defaults, a || {});
    delete S.dsp.preview;
    if (!cmp) delete S.dsp.compare;
    return trial;
  }

  /** The DSP settings were set for good some other way (settings import, another window). */
  clear() { this.kept = null; }

  /** What the settings file gets. */
  forSave(S) { return this.kept ? Object.assign({}, S, { dsp: this.kept }) : S; }
}

module.exports = { DspTrial };
