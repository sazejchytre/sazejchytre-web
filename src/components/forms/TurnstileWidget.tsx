'use client'

/**
 * Cloudflare's widget and its script. Loaded only when the visitor starts
 * filling the form in, so a page with a form does not download it up front.
 */
import Script from 'next/script'

const SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=auto'

export type TurnstileWidgetProps = {
  siteKey: string
  theme: 'auto' | 'light' | 'dark'
}

const TurnstileWidget = ({ siteKey, theme }: TurnstileWidgetProps) => (
  <>
    <div
      className="cf-turnstile"
      data-sitekey={siteKey}
      data-theme={theme}
      // Czech, so the challenge matches the language of the form.
      data-language="cs"
    />

    {/*
      `afterInteractive` rather than `lazyOnload`: by the time this mounts the
      visitor is already filling the form in, so the token is wanted promptly
      rather than at the next idle moment.
    */}
    <Script src={SCRIPT_SRC} strategy="afterInteractive" />
  </>
)

export default TurnstileWidget
