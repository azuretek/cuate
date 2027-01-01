// The framework's one import of Sonner (issue 556). Sonner places the app's notice cards, piles them with the newest in
// front, spreads the pile out on hover or tap, moves them in, between and out, and lets a card be swiped away; the card
// itself stays the app's own. Its stylesheet is not injected (the page's style-src 'self' refuses an injected <style>,
// and patches/sonner@2.0.8.patch turns the injection off): scripts/gen-page-bundle.mjs ships sonner/dist/styles.css in
// core/build/page.css instead.
export { Toaster, toast } from 'sonner';
