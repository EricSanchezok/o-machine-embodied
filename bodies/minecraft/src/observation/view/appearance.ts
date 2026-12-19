import type { Bot } from "mineflayer";
import { readPlayerSlots } from "../read/inventory.js";

export function equipment(bot: Bot) {
  const slots = readPlayerSlots(bot);
  const label = (slot: number) => slots[slot]?.name ?? null;
  return {
    head: label(5),
    torso: label(6),
    legs: label(7),
    feet: label(8),
    main_hand: label(36 + bot.quickBarSlot),
    off_hand: label(45),
  };
}

// Draw only the front and back UV islands on an isolated canvas. No world
// camera, hidden skin pixels or external URLs enter the picture.
export const appearanceScript = `
async function drawAppearance(encoded, slim, gear) {
  const canvas=document.createElement("canvas");
  canvas.width=960; canvas.height=600;
  const ctx=canvas.getContext("2d"); ctx.imageSmoothingEnabled=false;
  ctx.fillStyle="#18242c";ctx.fillRect(0,0,960,600);
  const skin=new Image();
  let available=false;
  if(encoded){
    skin.src="data:image/png;base64,"+encoded;
    try{
      await skin.decode();
      available=skin.width===64 && (skin.height===64 || skin.height===32);
    } catch {}
  }
  const modern=skin.height===64;
  const w=slim && modern ? 3:4;
  function person(center,back,armored){
    ctx.save();ctx.translate(center,52);ctx.scale(14,14);
    function face(x,y,u,v,width,height,depth,mirror=false,layer=false){
      if(!available){
        if(!layer){ctx.fillStyle='#53636b';ctx.fillRect(x,y,width,height)}
        return;
      }
      ctx.save();
      if(mirror){ctx.translate(2*x+width,0);ctx.scale(-1,1)}
      ctx.drawImage(skin,u+depth+(back?width+depth:0),v+depth,width,height,x,y,width,height);
      ctx.restore();
    }
    function body(layer){
      const delta=layer?16:0;
      face(-4,0,layer?32:0,0,8,8,8,false,layer);
      if(layer && !modern)return;
      face(-4,8,16,16+delta,8,12,4,false,layer);
      const right=back?4:-4-w, left=back?-4-w:4;
      face(right,8,40,16+delta,w,12,4,false,layer);
      face(left,8,modern?(layer?48:32):40,modern?48:16,w,12,4,!modern,layer);
      face(back?0:-4,20,0,16+delta,4,12,4,false,layer);
      face(back?-4:0,20,modern?(layer?0:16):0,modern?48:16,4,12,4,!modern,layer);
    }
    body(false);body(true);
    if(armored){
      const metals={iron:'#ced3d4',golden:'#edbc44',leather:'#9c6243',diamond:'#36d9cf',netherite:'#514756',chainmail:'#8f9192'};
      function plate(name,x,y,width,height){
        if(!name)return;
        ctx.fillStyle=metals[name.split('_')[0]]||'#798db5';
        ctx.fillRect(x,y,width,height);
        ctx.fillStyle='rgba(0,0,0,.28)';ctx.fillRect(x,y+height-1,width,1);
      }
      plate(gear.head,-4.4,-.4,8.8,3);plate(gear.head,-4.4,2,1.4,5);plate(gear.head,3,2,1.4,5);
      plate(gear.torso,-4.4,8,8.8,10);
      for(const side of [-1,1]){
        plate(gear.torso,side<0?-4.4-w:4,7.8,w+.4,4.2);
        plate(gear.legs,side<0?-4.2:0,18,4.2,10);
        plate(gear.feet,side<0?-4.4:0,27.5,4.4,4.8);
      }
    }
    ctx.restore();
  }
  person(160,false,false);person(480,true,false);person(800,false,true);
  ctx.textAlign='center';ctx.font='20px sans-serif';ctx.fillStyle='#e1e8ee';
  ctx.fillText(available?'Skin · front':'Skin unavailable',160,553);
  ctx.fillText(available?'Skin · back':'Skin unavailable',480,553);
  ctx.fillText('Equipment · schematic',800,553);
  return {available,jpeg:canvas.toDataURL('image/jpeg',0.95).split(',')[1]};
};
`;
