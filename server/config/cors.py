"""CORS for one origin: the browser app (WEB_ORIGIN), which is a device like
any other and sends its token as a bearer header. No cookies cross over
(no Allow-Credentials), so a page there can't act as whoever is signed in
to these web pages."""

from django.conf import settings
from django.http import HttpResponse

# _local_blobs stands in for the bucket in development.
PATHS = ("/api/", "/_local_blobs/")


class WebOriginMiddleware:
    sync_capable = True
    async_capable = False

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if not request.path.startswith(PATHS):
            return self.get_response(request)
        allowed = bool(settings.WEB_ORIGIN) and request.headers.get("Origin") == settings.WEB_ORIGIN
        if allowed and request.method == "OPTIONS" and "Access-Control-Request-Method" in request.headers:
            response = HttpResponse(status=204)
            response["Access-Control-Allow-Methods"] = "GET, POST, PUT"
            response["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
            response["Access-Control-Max-Age"] = "7200"
        else:
            response = self.get_response(request)
        response["Vary"] = ", ".join(filter(None, [response.get("Vary"), "Origin"]))
        if allowed:
            response["Access-Control-Allow-Origin"] = settings.WEB_ORIGIN
        return response
