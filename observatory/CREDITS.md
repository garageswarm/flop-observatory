# Credits

## Reports from outside

- 2026-12-03: public repository pull request #1 reported that `npm test` failed on a clean checkout because tests importing `dist/` ran before a build. Confirmed independently and fixed with our own change and tests so `npm test` builds first (`npm run test:only` runs the suite without rebuilding).
