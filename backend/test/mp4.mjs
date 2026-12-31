// Synthetic boxes with no encoded images or sound.
function box(type,...parts) {
  const body=Buffer.concat(parts),header=Buffer.alloc(8);
  header.writeUInt32BE(body.length+8);
  header.write(type,4);
  return Buffer.concat([header,body]);
}
const track=kind=>box('trak',box('mdia',box('hdlr',Buffer.alloc(8),Buffer.from(kind))));
export const container=(audio=true)=>Buffer.concat([box('ftyp',Buffer.from('isom')),
  box('moov',track('vide'),...(audio?[track('soun')]:[])),box('mdat',Buffer.from('soun'))]);
