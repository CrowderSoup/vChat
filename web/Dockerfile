# site/ is app/ui/build-web, put here by .forgejo/workflows/web.yml.
FROM node:24-alpine AS build
WORKDIR /build
COPY . .
RUN policy="$(node csp.mjs site)" && awk -v p="$policy" '{ i = index($0, "@CSP@"); if (i) $0 = substr($0, 1, i - 1) p substr($0, i + 5); print }' nginx.conf > default.conf \
 && grep -q "sha256-" default.conf \
 && find site -type f \( -name '*.js' -o -name '*.css' -o -name '*.wasm' -o -name '*.html' \) -exec gzip -9 -k {} +

FROM nginx:1.28-alpine
COPY --from=build /build/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /build/site /site
EXPOSE 8080
