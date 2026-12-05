# -*- coding: utf-8 -*-
"""Genera las imágenes de promoción de ApkStart para la cuenta oficial de WeChat / Douyin (Pillow, sin dependencias de servicios de terceros)"""
import os
import qrcode
from PIL import Image, ImageDraw, ImageFont, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IMG = os.path.join(ROOT, 'docs', 'images')
OUT = os.path.join(ROOT, 'docs', 'promo', 'assets')
os.makedirs(OUT, exist_ok=True)

FONT_B = 'C:/Windows/Fonts/msyhbd.ttc'
FONT_R = 'C:/Windows/Fonts/msyh.ttc'
BG = (13, 17, 23)
PANEL = (22, 30, 38)
GREEN = (61, 220, 132)
WHITE = (240, 246, 242)
MUTED = (148, 163, 174)


def font(size, bold=False):
    return ImageFont.truetype(FONT_B if bold else FONT_R, size)


def grad(w, h, top=(13, 17, 23), bottom=(18, 38, 28)):
    im = Image.new('RGB', (w, h))
    d = ImageDraw.Draw(im)
    for y in range(h):
        t = y / max(1, h - 1)
        d.line([(0, y), (w, y)], fill=tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return im


def wrap(draw, text, f, max_w):
    lines, cur = [], ''
    for ch in text:
        if ch == '\n':
            lines.append(cur)
            cur = ''
            continue
        if draw.textlength(cur + ch, font=f) > max_w and cur:
            lines.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines


def text_block(draw, xy, text, size, color, max_w, bold=False, spacing=12):
    f = font(size, bold)
    x, y = xy
    for line in wrap(draw, text, f, max_w):
        draw.text((x, y), line, font=f, fill=color)
        y += size + spacing
    return y


def rounded(im, box, radius, fill, outline=None, width=1):
    d = ImageDraw.Draw(im)
    d.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def paste_fit(canvas, img, box, radius=0):
    """Escala proporcionalmente y pega centrado dentro de box"""
    x, y, w, h = box
    r = min(w / img.width, h / img.height)
    im = img.resize((int(img.width * r), int(img.height * r)), Image.LANCZOS)
    px, py = x + (w - im.width) // 2, y + (h - im.height) // 2
    if radius and im.mode == 'RGB':
        mask = Image.new('L', im.size, 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, im.width - 1, im.height - 1), radius=radius, fill=255)
        canvas.paste(im, (px, py), mask)
    else:
        canvas.paste(im, (px, py), im.getchannel('A') if im.mode == 'RGBA' else None)
    return (px, py, im.width, im.height)


def qr_png(url, size=520):
    qr = qrcode.QRCode(version=None, error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=12, border=2)
    qr.add_data(url)
    qr.make(fit=True)
    im = qr.make_image(fill_color='#0d1117', back_color='white').convert('RGB')
    return im.resize((size, size), Image.LANCZOS)


LOGO = Image.open(os.path.join(IMG, 'logo.png')).convert('RGB')
APP = Image.open(os.path.join(IMG, 'app.png')).convert('RGB')
HONGGUO = Image.open(os.path.join(IMG, 'compat-hongguo-playing.png')).convert('RGB')
BRAND = Image.open(os.path.join(IMG, 'brand.png')).convert('RGB')
RELEASE = 'https://github.com/RoutineMiku/apkstart/releases/tag/v0.2.2'


# ---------- Portada de la cuenta oficial de WeChat 900x383 ----------
def cover():
    im = grad(900, 383, (13, 17, 23), (16, 40, 28))
    d = ImageDraw.Draw(im)
    # Resplandor de fondo
    glow = Image.new('RGBA', (900, 383), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((-120, 180, 420, 620), fill=(61, 220, 132, 28))
    glow = glow.filter(ImageFilter.GaussianBlur(60))
    im = Image.alpha_composite(im.convert('RGBA'), glow).convert('RGB')
    d = ImageDraw.Draw(im)
    paste_fit(im, LOGO, (36, 60, 262, 262), radius=34)
    text_block(d, (330, 78), 'ApkStart', 62, WHITE, 540, bold=True, spacing=0)
    text_block(d, (334, 158), 'Doble clic en un .apk y la app Android corre en Windows', 26, GREEN, 530, bold=True)
    text_block(d, (334, 214), 'Código abierto · Gratis · Ventana independiente · Imagen ARM integrada', 20, MUTED, 530)
    rounded(im, (334, 274, 650, 322), 24, fill=(61, 220, 132))
    d.text((356, 282), 'v0.2.2  Versión completa lista para usar', font=font(22, True), fill=(9, 22, 15))
    im.save(os.path.join(OUT, 'wechat-cover.jpg'), quality=94)
    return im


# ---------- Códigos QR de la página de descarga ----------
def download_qr():
    """Para el cuerpo del artículo: dos códigos QR que llevan cada uno a un instalador (escanear y descargar)"""
    im = Image.new('RGB', (1080, 700), (247, 250, 248))
    d = ImageDraw.Draw(im)
    rounded(im, (24, 24, 1056, 676), 28, fill=(255, 255, 255), outline=(222, 232, 226), width=2)
    d.text((60, 52), 'Escanea para descargar ApkStart v0.2.2', font=font(40, True), fill=(13, 17, 23))
    d.text((62, 110), 'En WeChat mantén pulsado el QR para reconocerlo, o pulsa «Leer el texto original» al final', font=font(24), fill=(100, 118, 108))
    cards = [
        (60, 'Ligera · 0,11 GB', 'ApkStart-v0.2.2-win64-portable.zip', 'Despliegue en un clic, unos 2 min'),
        (560, 'Completa · 1,35 GB', 'ApkStart-v0.2.2-win64-full.7z.001', 'Motor + imagen integrados, se descomprime y se usa'),
    ]
    for x, name, asset, tip in cards:
        rounded(im, (x, 170, x + 460, 636), 24, fill=(246, 250, 247), outline=(222, 232, 226), width=2)
        d.text((x + 26, 192), name, font=font(30, True), fill=(13, 17, 23))
        url = f'https://github.com/RoutineMiku/apkstart/releases/download/v0.2.2/{asset}'
        paste_fit(im, qr_png(url, 360), (x + 50, 240, 360, 360))
        d.text((x + 26, 608), tip, font=font(22), fill=(80, 100, 90))
    im.save(os.path.join(OUT, 'download-qr.png'))
    return im


# ---------- Carrusel vertical de Douyin 1080x1440 ----------
W, H = 1080, 1440


def douyin_base(idx, title, subtitle=None):
    im = grad(W, H, (11, 15, 20), (14, 34, 24))
    d = ImageDraw.Draw(im)
    # Barra de marca superior
    paste_fit(im, LOGO, (64, 62, 92, 92), radius=20)
    d.text((178, 78), 'ApkStart', font=font(38, True), fill=WHITE)
    d.text((178, 126), 'Powered by RoutineMiku', font=font(22), fill=MUTED)
    # Número de página
    d.text((930, 80), f'{idx}/5', font=font(30, True), fill=GREEN)
    y = text_block(d, (64, 232), title, 62, WHITE, 950, bold=True, spacing=14)
    if subtitle:
        text_block(d, (64, y + 20), subtitle, 30, GREEN, 950)
    return im, d


def dy1():
    im, d = douyin_base(1, 'Doble clic en un .apk\ny la app Android corre en tu PC', 'Sin emulador, sin pelearte con el entorno')
    # Logo grande centrado
    paste_fit(im, LOGO, (290, 560, 500, 500), radius=70)
    rounded(im, (190, 1110, 890, 1190), 40, fill=(61, 220, 132))
    d.text((250, 1126), 'Código abierto · Gratis · Portátil de un solo archivo', font=font(38, True), fill=(9, 22, 15))
    text_block(d, (64, 1250), 'El lanzador de apps Android más ligero para Windows', 32, MUTED, 950)
    im.save(os.path.join(OUT, 'douyin-1.png'))
    return im


def dy2():
    im, d = douyin_base(2, '¡Lo complicado que era\nabrir una app Android!')
    items = [
        ('Descarga lenta', 'Emuladores de varios GB, y a esperar'),
        ('No se instala', 'Las apps ARM dan NO_MATCHING_ABIS'),
        ('Demasiado pesado', 'Al abrir el emulador, ventiladores a tope y anuncios'),
    ]
    y = 540
    for t, sub in items:
        rounded(im, (64, y, 1016, y + 210), 28, fill=PANEL, outline=(48, 66, 58), width=2)
        d.text((110, y + 34), '✕', font=font(52, True), fill=(240, 96, 96))
        d.text((190, y + 30), t, font=font(44, True), fill=WHITE)
        d.text((190, y + 108), sub, font=font(30), fill=MUTED)
        y += 240
    text_block(d, (64, 1300), 'Así que me hice uno yo mismo: ApkStart', 40, GREEN, 950, bold=True)
    im.save(os.path.join(OUT, 'douyin-2.png'))
    return im


def dy3():
    im, d = douyin_base(3, 'Cuatro características, listas nada más instalar')
    feats = [
        ('Instalar con doble clic', 'Asocia .apk, doble clic e instala, con acceso directo'),
        ('Ventana independiente', 'Cada app en su ventana redimensionable'),
        ('Intercambio de archivos', 'Carpeta compartida PC ↔ Android, arrastra y usa'),
        ('Motor oficial', 'Google Android Emulator + AEHD aceleración por hardware'),
    ]
    y = 470
    for i, (t, sub) in enumerate(feats):
        rounded(im, (64, y, 1016, y + 160), 26, fill=PANEL)
        rounded(im, (92, y + 34, 172, y + 114), 20, fill=(61, 220, 132))
        d.text((112, y + 48), f'0{i+1}', font=font(36, True), fill=(9, 22, 15))
        d.text((210, y + 24), t, font=font(40, True), fill=WHITE)
        d.text((210, y + 90), sub, font=font(27), fill=MUTED)
        y += 180
    rounded(im, (64, 1200, 1016, 1310), 28, fill=(20, 48, 33), outline=GREEN, width=2)
    d.text((100, 1228), 'Activa el modo ARM en Ajustes con un clic', font=font(38, True), fill=GREEN)
    d.text((100, 1286), 'Las apps solo-ARM también se instalan y ejecutan', font=font(26), fill=MUTED)
    im.save(os.path.join(OUT, 'douyin-3.png'))
    return im


def dy4():
    im, d = douyin_base(4, 'Apps ARM / de ByteDance\n¡ahora sí funcionan!', 'La imagen de Android 14 trae la nueva capa de traducción')
    paste_fit(im, HONGGUO, (330, 470, 420, 760), radius=30)
    rounded(im, (64, 1250, 1016, 1360), 28, fill=PANEL)
    text_block(d, (100, 1266), 'Probado con Hongguo: instalar → recomendaciones → vídeo, sin cierres', 30, GREEN, 890, bold=True)
    im.save(os.path.join(OUT, 'douyin-4.png'))
    return im


def dy5():
    im, d = douyin_base(5, 'Dos versiones, a elegir', 'La completa se descomprime y se usa, sin descargas')
    rounded(im, (64, 460, 1016, 660), 30, fill=PANEL)
    text_block(d, (100, 486), 'Ligera  0,11 GB', 40, WHITE, 880, bold=True)
    text_block(d, (100, 548), 'Despliegue en un clic al primer inicio, unos 2 min', 28, MUTED, 880)
    rounded(im, (64, 690, 1016, 910), 30, fill=(20, 48, 33), outline=GREEN, width=2)
    text_block(d, (100, 716), 'Completa  1,35 GB  ★ Recomendada', 40, GREEN, 880, bold=True)
    text_block(d, (100, 778), 'Motor + AEHD + imagen Android 14 (capa de traducción)', 28, WHITE, 880)
    text_block(d, (100, 826), 'Descomprime y abre ApkStart.exe: directo a la interfaz', 28, MUTED, 880)
    paste_fit(im, qr_png(RELEASE, 400), (64, 950, 400, 400))
    text_block(d, (510, 990), 'Escanea y descarga', 46, WHITE, 500, bold=True)
    text_block(d, (510, 1060), 'Busca en GitHub\nRoutineMiku/apkstart', 30, MUTED, 500, spacing=6)
    text_block(d, (510, 1170), 'Douyin @日常MIKU', 34, GREEN, 500, bold=True)
    text_block(d, (510, 1224), 'Cuenta oficial: QR en el perfil', 28, MUTED, 500)
    im.save(os.path.join(OUT, 'douyin-5.png'))
    return im


if __name__ == '__main__':
    cover()
    download_qr()
    dy1(); dy2(); dy3(); dy4(); dy5()
    for f in sorted(os.listdir(OUT)):
        print(' ', f, os.path.getsize(os.path.join(OUT, f)) // 1024, 'KB')
