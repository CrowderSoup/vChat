from django.urls import path

from . import views

urlpatterns = [
    path("api/releases", views.upload, name="release-upload"),
    path("app", views.app_page, name="app"),
    path("app/latest.apk", views.download_latest, name="app-latest"),
    path("app/latest/<str:platform>", views.download_latest, name="app-latest-platform"),
    path("dl/<str:token>/", views.obtainium_index, name="obtainium"),
    path("dl/<str:token>/<str:filename>", views.obtainium_file, name="obtainium-file"),
]
