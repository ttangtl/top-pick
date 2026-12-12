// 由 tools/build.mjs 生成 web/sw.js，不要直接改 web/sw.js。
// 第一次打开时把整页（含数据和头像）存进手机，之后断网也能秒开；数据更新后缓存名变，自动换新。
const CACHE = 'pick-68cc023d33';
const FILES = ["./","index.html","app.js","style.css","manifest.webmanifest","icon.svg","icon-180.png","icon-192.png","icon-512.png","data/champions.json","data/pool.json","data/na.json","data/cn.json","data/global.json","data/builds.json","data/notes.json","icons/Aatrox.jpg","icons/Ahri.jpg","icons/Akali.jpg","icons/Akshan.jpg","icons/Alistar.jpg","icons/Ambessa.jpg","icons/Amumu.jpg","icons/Anivia.jpg","icons/Annie.jpg","icons/Aphelios.jpg","icons/Ashe.jpg","icons/AurelionSol.jpg","icons/Aurora.jpg","icons/Azir.jpg","icons/Bard.jpg","icons/Belveth.jpg","icons/Blitzcrank.jpg","icons/Brand.jpg","icons/Braum.jpg","icons/Briar.jpg","icons/Caitlyn.jpg","icons/Camille.jpg","icons/Cassiopeia.jpg","icons/Chogath.jpg","icons/Corki.jpg","icons/Darius.jpg","icons/Diana.jpg","icons/Draven.jpg","icons/DrMundo.jpg","icons/Ekko.jpg","icons/Elise.jpg","icons/Evelynn.jpg","icons/Ezreal.jpg","icons/Fiddlesticks.jpg","icons/Fiora.jpg","icons/Fizz.jpg","icons/Galio.jpg","icons/Gangplank.jpg","icons/Garen.jpg","icons/Gnar.jpg","icons/Gragas.jpg","icons/Graves.jpg","icons/Gwen.jpg","icons/Hecarim.jpg","icons/Heimerdinger.jpg","icons/Hwei.jpg","icons/Illaoi.jpg","icons/Irelia.jpg","icons/Ivern.jpg","icons/Janna.jpg","icons/JarvanIV.jpg","icons/Jax.jpg","icons/Jayce.jpg","icons/Jhin.jpg","icons/Jinx.jpg","icons/Kaisa.jpg","icons/Kalista.jpg","icons/Karma.jpg","icons/Karthus.jpg","icons/Kassadin.jpg","icons/Katarina.jpg","icons/Kayle.jpg","icons/Kayn.jpg","icons/Kennen.jpg","icons/Khazix.jpg","icons/Kindred.jpg","icons/Kled.jpg","icons/KogMaw.jpg","icons/KSante.jpg","icons/Leblanc.jpg","icons/LeeSin.jpg","icons/Leona.jpg","icons/Lillia.jpg","icons/Lissandra.jpg","icons/Locke.jpg","icons/Lucian.jpg","icons/Lulu.jpg","icons/Lux.jpg","icons/Malphite.jpg","icons/Malzahar.jpg","icons/Maokai.jpg","icons/MasterYi.jpg","icons/Mel.jpg","icons/Milio.jpg","icons/MissFortune.jpg","icons/MonkeyKing.jpg","icons/Mordekaiser.jpg","icons/Morgana.jpg","icons/Naafiri.jpg","icons/Nami.jpg","icons/Nasus.jpg","icons/Nautilus.jpg","icons/Neeko.jpg","icons/Nidalee.jpg","icons/Nilah.jpg","icons/Nocturne.jpg","icons/Nunu.jpg","icons/Olaf.jpg","icons/Orianna.jpg","icons/Ornn.jpg","icons/Pantheon.jpg","icons/Poppy.jpg","icons/Pyke.jpg","icons/Qiyana.jpg","icons/Quinn.jpg","icons/Rakan.jpg","icons/Rammus.jpg","icons/RekSai.jpg","icons/Rell.jpg","icons/Renata.jpg","icons/Renekton.jpg","icons/Rengar.jpg","icons/Riven.jpg","icons/Rumble.jpg","icons/Ryze.jpg","icons/Samira.jpg","icons/Sejuani.jpg","icons/Senna.jpg","icons/Seraphine.jpg","icons/Sett.jpg","icons/Shaco.jpg","icons/Shen.jpg","icons/Shyvana.jpg","icons/Singed.jpg","icons/Sion.jpg","icons/Sivir.jpg","icons/Skarner.jpg","icons/Smolder.jpg","icons/Sona.jpg","icons/Soraka.jpg","icons/Swain.jpg","icons/Sylas.jpg","icons/Syndra.jpg","icons/TahmKench.jpg","icons/Taliyah.jpg","icons/Talon.jpg","icons/Taric.jpg","icons/Teemo.jpg","icons/Thresh.jpg","icons/Tristana.jpg","icons/Trundle.jpg","icons/Tryndamere.jpg","icons/TwistedFate.jpg","icons/Twitch.jpg","icons/Udyr.jpg","icons/Urgot.jpg","icons/Varus.jpg","icons/Vayne.jpg","icons/Veigar.jpg","icons/Velkoz.jpg","icons/Vex.jpg","icons/Vi.jpg","icons/Viego.jpg","icons/Viktor.jpg","icons/Vladimir.jpg","icons/Volibear.jpg","icons/Warwick.jpg","icons/Xayah.jpg","icons/Xerath.jpg","icons/XinZhao.jpg","icons/Yasuo.jpg","icons/Yone.jpg","icons/Yorick.jpg","icons/Yunara.jpg","icons/Yuumi.jpg","icons/Zaahen.jpg","icons/Zac.jpg","icons/Zed.jpg","icons/Zeri.jpg","icons/Ziggs.jpg","icons/Zilean.jpg","icons/Zoe.jpg","icons/Zyra.jpg"];

// cache: 'reload'：直接找服务器要，不用浏览器自己的 HTTP 缓存。GitHub Pages 给每个文件 10 分钟缓存，
// 不这样的话，发布前 10 分钟内打开过的手机会把旧的网页、数据装进新版本缓存里（11-26 实测）。
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
    // 补全的对位打法（data/ai/）不在清单里，太大；看过哪个对面就存哪个，之后断网也能看
    if (res.ok && new URL(e.request.url).pathname.includes('/data/ai/')) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  })));
});
