import { describe, expect, it } from 'vitest';
import { extractD2cDetailPhotos } from '../adapters/d2c';

const url = 'https://dealer.test/neufs/inventaire/Truck-id123.html';
const vin = '1ABC2345678901234';
const cdn = 'https://imagescdn.d2cmedia.ca/cb012/1964/123';
const factory = 'https://carimagescdn.d2cmedia.ca/newcarimages/fr/cbabc/Chevrolet/Silverado 1500/2027/2100/488322/tan';
function page(images: string[], count = images.length) {
  return '<meta property="og:url" content="' + url + '">' +
    '<script type="application/ld+json">{"vehicleIdentificationNumber":"' + vin + '"}</script>' +
    '<!-- OPEN PICTUREVIEWER --><img alt="Truck - photo 1 de ' + count + '"><ul class="slides">' +
    images.map(src => '<li><a rel="slider-lightbox[slider-pro-slide-12]" href="' + src + '"></a></li>').join('') +
    '</ul><!-- CLOSE PICTUREVIEWER -->';
}
describe('D2C truck galleries', () => {
  it('keeps the full ordered gallery including pictures 21 and 22', () => {
    const photos = Array.from({ length: 22 }, (_, i) => cdn + '/' + (i + 1) + '/Truck.jpg');
    expect(extractD2cDetailPhotos(page(photos), url, vin)).toEqual(photos);
  });
  it('identifies the manufacturer slideshow from the selected detail page only', () => {
    const photos = ['profile', 'interior', 'dash'].map(name => factory + '/' + name + '.png');
    const html = page(photos) + '<a rel="slider-lightbox[other]" href="' + factory + '/other.png"></a>';
    expect(extractD2cDetailPhotos(html, url, vin)).toEqual(photos.map(u => new URL(u).href));
    expect(extractD2cDetailPhotos(html, url, 'OTHER000000000000')).toEqual([]);
    expect(extractD2cDetailPhotos(html, url.replace('123', '456'), vin)).toEqual([]);
    expect(extractD2cDetailPhotos(html.replace('og:url','other'), url, vin)).toEqual([]);
  });
  it('rejects incomplete, duplicated, unrelated and untrusted slides', () => {
    const a = cdn + '/1/Truck.jpg';
    for (const other of [a, a.replace('/123/', '/124/'), 'https://other.test/2.jpg', 'http://imagescdn.d2cmedia.ca/cb1/1964/123/2/test.jpg']) {
      expect(extractD2cDetailPhotos(page([a, other]), url, vin)).toEqual([]);
    }
    expect(extractD2cDetailPhotos(page([a], 12), url, vin)).toEqual([]);
  });
});
