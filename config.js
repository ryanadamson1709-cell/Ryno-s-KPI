/*
 * Share Odds on Supabase: the project the website signs in to and reads daily prices from.
 * Both values are meant to be public: the publishable key can only do what the row-level
 * security in supabase/migrations allows (each person reaches only their own rows; prices
 * are read-only). Never put a secret key (sb_secret_...) or an Alpaca key here.
 * To run the site without accounts, set window.SHARE_ODDS_CLOUD = null.
 */
window.SHARE_ODDS_CLOUD = {
  url: 'https://pxlicrqyeqgyvckfqcfy.supabase.co',
  key: 'sb_publishable_cd1SyDCdO_qehNLzmidNrw_f6bvd6aH',
};
