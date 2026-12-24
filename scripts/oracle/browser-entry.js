/* Browser-only reference harness. All dependencies are provided locally
 * by the verifier; this file is not embedded into generated Godot games. */
globalThis.global=globalThis;
globalThis.Buffer=require('buffer').Buffer;
globalThis.process=require('process/browser');
const VM=require('scratch-vm/src/virtual-machine');
const Render=require('tw2gd-render-source');
const Storage=require('@turbowarp/scratch-storage');
const AudioEngine=require('scratch-audio');
const BitmapAdapter=require('@turbowarp/scratch-svg-renderer').BitmapAdapter;
window.TW2GDOracle={VM,Render,Storage,AudioEngine,BitmapAdapter};
