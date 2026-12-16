/* Inlined at the top of every compiled artifact (compile.ts), so it runs inside the sandboxed frame,
   ahead of the libraries and of anything a model wrote. It defines the host object the bundle's
   bootstrap mounts through (ARTIFACT_HOST_GLOBAL in transpileReactArtifact.ts). */
(function () {
  var reported = false;

  function describe(error) {
    try {
      return String(error).replace(/^Uncaught /, '');
    } catch (_) {
      return 'Unknown error';
    }
  }

  function onError(error) {
    if (reported) return;
    reported = true;
    window.parent.postMessage({ type: 'artifact-error', message: describe(error).slice(0, 1000) }, '*');
  }

  window.addEventListener('error', function (event) {
    // A browser notice about layout timing, not a failure. Recharts' responsive container can cause it.
    if (/^ResizeObserver loop/.test(event.message || '')) return;
    onError(event.error || event.message);
  });

  function guarded(handler) {
    return function () {
      try {
        return handler.apply(this, arguments);
      } catch (error) {
        onError(error);
        throw error;
      }
    };
  }

  // React rethrows a handler's error from its own file, which the browser reports to this
  // opaque-origin document only as "Script error.", so the real message is caught here.
  function guardHandlers(React) {
    var createElement = React.createElement;
    React.createElement = function (type, props) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof type === 'string' && props) {
        args[1] = Object.assign({}, props);
        Object.keys(props).forEach(function (key) {
          if (/^on[A-Z]/.test(key) && typeof props[key] === 'function') args[1][key] = guarded(props[key]);
        });
      }
      return createElement.apply(this, args);
    };
  }

  // For the same reason a render error is caught by a boundary rather than by window.onerror.
  function wrap(element) {
    var React = window.React;
    guardHandlers(React);
    class Boundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch(error) {
        onError(error);
      }
      render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    return React.createElement(Boundary, null, element);
  }

  window.__b4mArtifactHost = { wrap: wrap, onError: onError };
})();
