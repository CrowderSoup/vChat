from django.contrib import admin
from django.http import HttpResponse
from django.shortcuts import render
from django.urls import include, path
from django.views.generic import RedirectView


def healthz(request):
    return HttpResponse("ok", content_type="text/plain")


def home(request):
    """The only web page that isn't sign-in: where to get the app."""
    return render(request, "home.html")


urlpatterns = [
    path("healthz", healthz),
    path("", home, name="home"),
    path("", include("apps.accounts.urls")),
    path("accounts/login/", RedirectView.as_view(url="/login/", query_string=True)),
    path("accounts/", include("allauth.urls")),
    path("", include("apps.devices.urls")),
    path("", include("apps.push.urls")),
    path("", include("apps.mls.urls")),
    path("", include("apps.releases.urls")),
    path("admin/", admin.site.urls),
]
