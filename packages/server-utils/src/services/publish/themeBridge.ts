/**
 * Publish - "Page theme" bridge injected INTO the sandboxed bundle.
 *
 * An artifact's `@media (prefers-color-scheme: ...)` rules follow the viewer's OS, and the
 * wrapper has no lever on that: an iframe's `prefers-color-scheme` ignores the parent's
 * `color-scheme`. So the wrapper's Page theme control (the widget, pages/api/publish/widget.ts)
 * sends the viewer's pick here and this bridge rewrites the artifact's own media queries:
 *   iframe -> parent : { b4m: 'theme-ready', adaptive: boolean }  (on run and again on load)
 *   parent -> iframe : { b4m: 'theme', scheme: 'system' | 'light' | 'dark' }
 *   iframe -> parent : { b4m: 'theme-state', adaptive: boolean }  (reply to every 'theme')
 * Either side may load first, so the widget sends its pick on start as well as on every
 * 'theme-ready', and learns `adaptive` from whichever of the two messages reaches it. The reply
 * is a different type so it never triggers another send.
 * `adaptive` says whether the document has any prefers-color-scheme rule at all; the widget
 * shows the control only then. Each `prefers-color-scheme: X` feature is rewritten to name the
 * scheme the OS currently reports (always true) or the other one (always false), which keeps
 * compound queries such as `screen and (prefers-color-scheme: dark)` intact. 'system' restores
 * the author's text. Rules in a stylesheet the frame cannot read (a cross-origin sheet) are
 * left alone.
 *
 * Message types must stay disjoint from the pin, print, sign-up gate and fragment bridges'.
 * Same source/origin validation as printBridge.ts. May never contain a literal `</script>`.
 */
export const THEME_BRIDGE_JS = String.raw`(function(){
  'use strict';
  var PO=(function(){try{return document.referrer?new URL(document.referrer).origin:'*';}catch(e){return '*';}})();
  var FEATURE=/prefers-color-scheme\s*:\s*(dark|light)/gi;
  var HAS=/prefers-color-scheme\s*:\s*(dark|light)/i;
  var originals=new WeakMap();
  var scheme='system';
  var rootScheme=null;
  function osDark(){try{return window.matchMedia('(prefers-color-scheme: dark)').matches;}catch(e){return false;}}
  function rewrite(text){
    if(scheme==='system'){return text;}
    var os=osDark()?'dark':'light';
    var other=os==='dark'?'light':'dark';
    return text.replace(FEATURE,function(m,v){return 'prefers-color-scheme: '+(v.toLowerCase()===scheme?os:other);});
  }
  function original(key,current){
    if(!originals.has(key)){originals.set(key,current);}
    return originals.get(key);
  }
  function visitRules(rules,found){
    if(!rules){return;}
    for(var i=0;i<rules.length;i++){
      var r=rules[i];
      if(r.media&&typeof r.media.mediaText==='string'){
        var text=original(r.media,r.media.mediaText);
        if(HAS.test(text)){
          found.adaptive=true;
          var next=rewrite(text);
          if(r.media.mediaText!==next){try{r.media.mediaText=next;}catch(e){}}
        }
      }
      if(r.styleSheet){var inner=null;try{inner=r.styleSheet.cssRules;}catch(e){}visitRules(inner,found);}
      if(r.cssRules){visitRules(r.cssRules,found);}
    }
  }
  function apply(){
    var found={adaptive:false};
    var sheets=document.styleSheets||[];
    for(var i=0;i<sheets.length;i++){
      var sheet=sheets[i];
      var node=sheet.ownerNode;
      if(node&&node.getAttribute){
        var attr=node.getAttribute('media');
        if(attr){
          var text=original(node,attr);
          if(HAS.test(text)){found.adaptive=true;var next=rewrite(text);if(attr!==next){node.setAttribute('media',next);}}
        }
      }
      var rules=null;
      try{rules=sheet.cssRules;}catch(e){}
      visitRules(rules,found);
    }
    var root=document.documentElement;
    if(root){
      if(rootScheme===null){rootScheme=root.style.colorScheme||'';}
      root.style.colorScheme=scheme==='system'?rootScheme:scheme;
    }
    return found.adaptive;
  }
  function announce(){
    var adaptive=apply();
    try{parent.postMessage({b4m:'theme-ready',adaptive:adaptive},PO);}catch(e){}
  }
  window.addEventListener('message',function(e){
    if(e.source!==window.parent){return;}
    if(PO!=='*'&&e.origin!==PO){return;}
    var d=e.data||{};
    if(d.b4m!=='theme'){return;}
    if(d.scheme!=='system'&&d.scheme!=='light'&&d.scheme!=='dark'){return;}
    scheme=d.scheme;
    var adaptive=apply();
    try{parent.postMessage({b4m:'theme-state',adaptive:adaptive},PO);}catch(e){}
  });
  try{window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(){apply();});}catch(e){}
  announce();
  if(document.readyState!=='complete'){window.addEventListener('load',announce);}
})();`;

/** Theme trigger, appended to every rendered bundle next to the print bridge. */
export function buildThemeBridgeTag(): string {
  return `<script>${THEME_BRIDGE_JS}</script>`;
}
