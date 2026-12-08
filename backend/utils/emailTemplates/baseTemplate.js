// Shared e-mail layout, in the Liftelo brand (docs/marketing/brand.md): light grey page, white card, black logo,
// black (#18181b) button, Inter/Arial text. E-mail clients do not render SVG, so the logo is a PNG served by the app
// (frontend/public/logo/liftelo-lockup.png) and falls back to the text "Liftelo" when images are blocked.
function logoUrl() {
  const base = String(process.env.APP_URL || '').trim().replace(/\/+$/, '') || 'https://app.liftelo.app';
  return `${base}/logo/liftelo-lockup.png`;
}

function buildEmailTemplate({ title, content, ctaText, ctaUrl, footerText, language }) {
  const ctaBlock = ctaText && ctaUrl
    ? `
      <div style="margin-top: 28px; text-align: center;">
        <a href="${ctaUrl}" style="background: #18181b; color: #ffffff; text-decoration: none; padding: 14px 28px; border-radius: 10px; font-weight: 600; font-size: 15px; display: inline-block;">
          ${ctaText}
        </a>
      </div>
      <p style="margin: 20px 0 0 0; font-size: 12px; line-height: 1.5; color: #71717a; text-align: center; word-break: break-all;">
        <a href="${ctaUrl}" style="color: #71717a; text-decoration: underline;">${ctaUrl}</a>
      </p>
    `
    : '';

  return `
  <div lang="${language === 'en' ? 'en' : 'hr'}" style="background: #f4f4f5; padding: 32px 16px; font-family: Inter, -apple-system, 'Segoe UI', Arial, sans-serif; color: #0f172a;">
    <div style="max-width: 560px; margin: 0 auto;">
      <div style="padding: 0 0 20px 0; text-align: center;">
        <img src="${logoUrl()}" alt="Liftelo" width="130" style="display: inline-block; height: auto; border: 0; font-size: 22px; font-weight: 700; color: #18181b;" />
      </div>
      <div style="background: #ffffff; border: 1px solid #e4e4e7; border-radius: 14px; padding: 32px 28px;">
        <h2 style="margin: 0 0 14px 0; font-size: 22px; line-height: 1.3; font-weight: 700; letter-spacing: -0.01em; color: #0f172a;">${title}</h2>
        <div style="font-size: 15px; line-height: 1.6; color: #3f3f46;">
          ${content}
        </div>
        ${ctaBlock}
      </div>
      <div style="padding: 20px 8px 0 8px; font-size: 12px; line-height: 1.5; color: #71717a; text-align: center;">
        ${footerText || ''}
      </div>
    </div>
  </div>
  `;
}

module.exports = { buildEmailTemplate };
