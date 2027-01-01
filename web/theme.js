// Line starts in seconds, relative to the trimmed recording.
const lyrics = [
  [7.44,'Breakfast is at eight.'],
  [11.18,'It’s eight oh one.'],
  [15.99,'Was it the curtains?'],
  [17.67,'Was it the vase?'],
  [19.35,'Was it the way that I slept on your face?'],
  [22.27,'You called me your baby'],
  [23.81,'You called me your queen'],
  [25.75,'Now I plead my case'],
  [27.33,'To a vending machine'],
  [29.09,'At seven fifty-nine'],
  [30.57,'I was the darling of the house'],
  [32.68,'At eight oh one'],
  [34.25,'I’m seeking legal counsel from a mouse'],
  [36.57,'There’s a little glowing light'],
  [38.21,'Above my empty bowl'],
  [39.85,'A tiny little window'],
  [40.81,'Looking straight into my soul'],
  [42.79,'I thought you put it there'],
  [44.21,'Because you missed me when you’re gone'],
  [47.75,'Oh…'],
  [49.33,'Oh, I see what’s going on.'],
  [52.79,'My human bought a camera'],
  [54.85,'To watch me starve'],
  [56.25,'My human bought a camera'],
  [58.21,'To watch me starve'],
  [60.33,'That little light is green'],
  [62.11,'I know I’m on your screen'],
  [63.81,'Am I the saddest little thing'],
  [65.37,'You’ve ever seen?'],
  [66.41,'My human bought a camera'],
  [70.03,'To watch me starve…'],
  [74.50,'♪'],
  [80.77,'There’s a little blue fish'],
  [82.57,'At the bottom of my dish'],
  [85.61,'I should never have to see that man.'],
  [88.43,'I’ve been pacing in the kitchen'],
  [90.13,'I’ve been crying down the hall'],
  [91.67,'I’ve been making direct eye contact'],
  [93.71,'With the camera on the wall'],
  [95.27,'I’ve tried to be patient'],
  [96.97,'I’ve tried to be brave'],
  [98.85,'I’ve written down the things'],
  [100.15,'That I would like upon my grave'],
  [104.22,'I haven’t eaten…'],
  [106.28,'I haven’t eaten…'],
  [108.41,'Since the last time that I ate.'],
  [111.09,'My human bought a camera'],
  [113.19,'To watch me starve'],
  [114.61,'My human bought a camera'],
  [116.57,'To watch me starve'],
  [118.45,'She can see me on her phone'],
  [120.37,'She can see me all alone'],
  [122.21,'She can see my little body'],
  [123.95,'Turning into skin and bone'],
  [125.69,'My human bought a camera'],
  [128.49,'To watch me starve…'],
  [132.95,'Telltail, Telltail'],
  [134.73,'Tell her what you saw'],
  [136.25,'A little girl approaching'],
  [137.79,'With a weak and trembling paw'],
  [139.89,'Telltail, Telltail'],
  [141.41,'Send the notification'],
  [142.91,'Tell my mother I’m a victim'],
  [144.71,'Of criminal starvation'],
  [147.33,'Send the notification…'],
  [151.30,'Send the notification…'],
  [156.98,'Did she get it?'],
  [161.47,'I know that she loves me'],
  [164.61,'She tells me every night'],
  [168.59,'She kisses my forehead'],
  [171.43,'And turns off the light'],
  [174.95,'But love is a complicated thing'],
  [178.57,'And difficult to measure'],
  [182.01,'Especially when breakfast'],
  [185.45,'Is my greatest earthly pleasure'],
  [191.47,'My human bought a camera'],
  [194.17,'To watch me starve'],
  [195.83,'My human bought a camera'],
  [197.57,'To watch me starve'],
  [199.29,'She paid for artificial intelligence'],
  [201.77,'She spared no expense'],
  [203.51,'A scoop of chicken kibble'],
  [204.89,'Would have cost her twenty cents'],
  [206.75,'My human bought a camera'],
  [210.19,'A very fancy camera'],
  [213.55,'My human bought a camera'],
  [218.37,'To watch me starve…'],
  [222.12,'Oh!'],
  [228.88,'I love you, Mommy.'],
  [234.02,'When’s lunch?'],
];

const duration=240.128;
const timeLabel=time=>Math.floor(time/60)+':'+String(Math.floor(time%60)).padStart(2,'0');
const skipIcon='<svg aria-hidden="true" viewBox="0 0 32 32" width="30" height="30">'+
  '<path d="M15 2 10 6l5 4M11 6h6a12 12 0 1 1-11 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'+
  '<text x="17" y="22" text-anchor="middle" font-size="12" font-weight="650" fill="currentColor">10</text></svg>';

customElements.define('theme-player',class extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <p class="about-copy">Telltail lets us know when Tuanz misses a meal. Here’s her side of the story.</p>
      <div class="theme-info">
        <div class="album" aria-hidden="true"><img src="/assets/portrait.webp" alt=""></div>
        <div><small>Telltail theme song</small><h3>My Human Bought a Camera to Watch Me Starve</h3></div>
      </div>
      <audio preload="none" src="/api/v1/theme.m4a"></audio>
      <div class="timeline">
        <input aria-label="Song position" type="range" min="0" max="${duration}" step="0.01" value="0">
        <div><span>0:00</span><span>${timeLabel(duration)}</span></div>
      </div>
      <div class="transport">
        <button type="button" class="back" aria-label="Back 10 seconds">${skipIcon}</button>
        <button type="button" class="play" aria-label="Play">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M6 4a1 1 0 0 1 1.5-.87l13 8a1 1 0 0 1 0 1.74l-13 8A1 1 0 0 1 6 20Z"/>
            <path d="M5 4h5v16H5zm9 0h5v16h-5z"/>
          </svg>
        </button>
        <button type="button" class="forward" aria-label="Forward 10 seconds">${skipIcon}</button>
      </div>
      <p class="song-error error" role="alert"></p>
      <div class="lyrics-head"><b>Lyrics</b><button class="follow" type="button" aria-pressed="true">Auto-scroll</button></div>
      <div class="lyrics" role="group" aria-label="Tap a lyric to seek">
        ${lyrics.map(([time,text])=>'<button type="button" data-time="'+time+'">'+text+'</button>').join('')}
      </div>`;
    const find=selector=>this.querySelector(selector);
    const audio=find('audio'),play=find('.play'),slider=find('input'),elapsed=find('.timeline span');
    const follow=find('.follow'),list=find('.lyrics'),error=find('.song-error');
    const reduced=matchMedia('(prefers-reduced-motion: reduce)');
    let current=-1,following=true;
    function center(smooth) {
      const line=list.children[current];
      const top=line ? line.offsetTop+(line.offsetHeight-list.clientHeight)/2 : 0;
      list.scrollTo({top,behavior:smooth && !reduced.matches?'smooth':'instant'});
    }
    function sync(time,smooth=false) {
      slider.value=time;
      elapsed.textContent=timeLabel(time);
      slider.setAttribute('aria-valuetext',timeLabel(time)+' of '+timeLabel(duration));
      slider.style.setProperty('--progress',time/duration*100+'%');
      const index=lyrics.findLastIndex(([start])=>start<=time);
      if(index===current)return;
      list.children[current]?.removeAttribute('aria-current');
      current=index;
      list.children[current]?.setAttribute('aria-current','true');
      if(following)center(smooth);
    }
    function setFollow(on) {
      following=on;
      follow.setAttribute('aria-pressed',String(on));
      if(on)center(true);
    }
    function seek(time) {
      const target=Math.min(duration,Math.max(0,time));
      audio.currentTime=target;
      sync(target);
    }
    function failed() {
      error.textContent='The song couldn’t play. Check your connection and tap Play to retry.';
    }
    play.onclick=async()=>{
      if(!audio.paused)return audio.pause();
      error.textContent='';
      if(audio.error)audio.load();
      if(audio.ended)seek(0);
      try { await audio.play(); }
      catch(e) { if(e.name!=='AbortError') failed(); }
    };
    audio.onplay=()=>play.setAttribute('aria-label','Pause');
    audio.onpause=()=>play.setAttribute('aria-label','Play');
    audio.onerror=failed;
    audio.ontimeupdate=()=>sync(audio.currentTime,!audio.seeking);
    audio.onseeked=()=>sync(audio.currentTime);
    slider.oninput=()=>seek(slider.valueAsNumber);
    find('.back').onclick=()=>seek(audio.currentTime-10);
    find('.forward').onclick=()=>seek(audio.currentTime+10);
    follow.onclick=()=>setFollow(!following);
    list.onwheel=list.ontouchmove=()=>setFollow(false);
    list.onclick=e=>{
      if(e.target.dataset.time) {
        seek(Number(e.target.dataset.time));
        setFollow(true);
      }
    };
    sync(0);
  }

  disconnectedCallback() {
    const audio=this.querySelector('audio');
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
});
