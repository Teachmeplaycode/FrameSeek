// A poor line can lose the page's own script or style. Nothing has been written here yet, so they are asked for again;
// what has come by then is in the cache.
(function () {
  var key = 'frameseek.boot:' + location.pathname // The study app has its own document in the same tab.
  var tries = 0
  var started = false
  try { tries = Number(sessionStorage.getItem(key)) || 0 } catch (e) { tries = 3 }
  // The page's script says when it is here. A part lost later is a matter for preload.js.
  window.frameSeekStart = function () {
    started = true
    try { sessionStorage.removeItem(key) } catch (e) { /* private window */ }
  }
  function lost() {
    try { sessionStorage.removeItem(key) } catch (e) { /* private window */ }
    var note = document.querySelector('.boot')
    if (!note) return
    note.className = 'boot boot--lost'
    note.setAttribute('role', 'alert')
    note.textContent = '网络不稳定，页面没有加载出来。'
    var again = document.createElement('button')
    again.type = 'button'
    again.textContent = '重新加载'
    again.onclick = function () { location.reload() }
    note.appendChild(again)
  }
  addEventListener('error', function (event) {
    var tag = event.target
    if (started || !tag || !tag.isConnected) return
    if (tag.tagName === 'LINK' && tag.rel === 'stylesheet') {
      var count = Number(tag.dataset.again) || 0
      if (count < 4) setTimeout(function () {
        if (tag.sheet) return
        var next = tag.cloneNode()
        next.dataset.again = count + 1
        tag.replaceWith(next)
      }, 500 * (count + 1))
    } else if (tag.tagName === 'SCRIPT' && tag.type === 'module') {
      if (tries > 2) return lost()
      try { sessionStorage.setItem(key, tries + 1) } catch (e) { return lost() }
      setTimeout(function () { location.reload() }, [600, 1500, 3000][tries])
    }
  }, true)
})()
