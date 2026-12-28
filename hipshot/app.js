/* Customer Hipshot → KYTALYST handoff.
   Builds https://kytalyst.com/?address=...&rehabLow=...&rehabHigh=...
   so a calculated Hipshot range can open KYTALYST prefilled. */
(function (root) {
  'use strict';

  const KYTALYST_ORIGIN = 'https://kytalyst.com/';
  let lastRehab = null;

  function roundedRehab(value) {
    if (value == null || value === '') return null;
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function kytalystHandoffUrl(opts) {
    opts = opts || {};
    const low = roundedRehab(opts.rehabLow);
    const high = roundedRehab(opts.rehabHigh);
    if (low == null || high == null) return KYTALYST_ORIGIN;
    const params = new URLSearchParams();
    const address = String(opts.address == null ? '' : opts.address).trim();
    if (address) params.set('address', address);
    params.set('rehabLow', String(Math.min(low, high)));
    params.set('rehabHigh', String(Math.max(low, high)));
    const query = params.toString();
    return query ? KYTALYST_ORIGIN + '?' + query : KYTALYST_ORIGIN;
  }

  function currentAddress() {
    const address = document.getElementById('address');
    const bidAddr = document.getElementById('bAddr');
    const fromForm = address && String(address.value || '').trim();
    const fromBid = bidAddr && String(bidAddr.value || '').trim();
    return fromForm || fromBid || '';
  }

  function refreshKytalystHandoff() {
    const card = document.getElementById('kytalystHandoff');
    const link = document.getElementById('kytalystCta');
    if (!card || !link) return KYTALYST_ORIGIN;
    const ready = lastRehab && roundedRehab(lastRehab.low) != null && roundedRehab(lastRehab.high) != null;
    card.hidden = !ready;
    const href = kytalystHandoffUrl({
      address: currentAddress(),
      rehabLow: ready ? lastRehab.low : null,
      rehabHigh: ready ? lastRehab.high : null
    });
    link.setAttribute('href', href);
    return href;
  }

  function setKytalystHandoff(low, high) {
    lastRehab = { low: low, high: high };
    return refreshKytalystHandoff();
  }

  function clearKytalystHandoff() {
    lastRehab = null;
    return refreshKytalystHandoff();
  }

  function bindKytalystHandoff() {
    ['address', 'bAddr'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', refreshKytalystHandoff);
    });
    refreshKytalystHandoff();
  }

  const api = {
    KYTALYST_ORIGIN: KYTALYST_ORIGIN,
    roundedRehab: roundedRehab,
    kytalystHandoffUrl: kytalystHandoffUrl,
    setKytalystHandoff: setKytalystHandoff,
    clearKytalystHandoff: clearKytalystHandoff,
    refreshKytalystHandoff: refreshKytalystHandoff,
    bindKytalystHandoff: bindKytalystHandoff
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.HipshotHandoff = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindKytalystHandoff);
    else bindKytalystHandoff();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
