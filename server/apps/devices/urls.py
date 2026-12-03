from django.urls import path

from . import views

urlpatterns = [
    path("api/login/start", views.login_start, name="login-start"),
    path("api/login/poll", views.login_poll, name="login-poll"),
    path("api/me", views.me, name="me"),
    path("api/devices/current/sign-out", views.sign_out, name="sign-out"),
    path("link", views.link, name="link"),
]
