import { html as diff2htmlHtml } from 'diff2html';
import { isProbablyReaderable, Readability } from '@mozilla/readability';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

const optionalBundle = {
    diff2htmlHtml,
    isProbablyReaderable,
    Readability,
    qrcode,
    jsQR,
    initialized: true,
};

export {
    diff2htmlHtml,
    isProbablyReaderable,
    Readability,
    qrcode,
    jsQR,
};

export default optionalBundle;
