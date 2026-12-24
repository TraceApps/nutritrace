/**
 * Runs in <head> before anything reads storage. Every Trace demo is served
 * from the same address (traceapps.github.io), where they would share one
 * localStorage, and the apps use the same setting names: this gives the demo
 * its own part of it. Also says which folder the demo is served from.
 * vite.demo.config.js fills in the __DEMO_ names from demo/app.js.
 */
(function () {
  var PREFIX = 'demo:' + __DEMO_KEY__ + ':';
  var folder = location.pathname.replace(/\/[^/]*$/, '');
  window[__DEMO_CONFIG__] = { basePath: folder };
  var real;
  try { real = window.localStorage; } catch (e) { return; }
  function keys() {
    var out = [];
    for (var i = 0; i < real.length; i++) {
      var k = real.key(i);
      if (k.indexOf(PREFIX) === 0) out.push(k.slice(PREFIX.length));
    }
    return out;
  }
  var api = {
    getItem: function (k) { return real.getItem(PREFIX + k); },
    setItem: function (k, v) { real.setItem(PREFIX + k, v); },
    removeItem: function (k) { real.removeItem(PREFIX + k); },
    key: function (i) { var k = keys()[i]; return k === undefined ? null : k; },
    clear: function () { keys().forEach(api.removeItem); },
  };
  var own = new Proxy(api, {
    get: function (t, k) { return k === 'length' ? keys().length : t[k]; },
    ownKeys: keys,
    getOwnPropertyDescriptor: function (t, k) {
      return { value: api.getItem(k), enumerable: true, configurable: true, writable: true };
    },
  });
  // The Proxy's target must not hold keys that ownKeys leaves out.
  Object.defineProperty(window, 'localStorage', { value: own, configurable: true });
})();
