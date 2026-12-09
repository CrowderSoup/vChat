from django.urls import path

from . import views

urlpatterns = [
    path("api/devices/current/mls", views.register_key, name="mls-register-key"),
    path("api/keypackages", views.key_packages, name="mls-key-packages"),
    path("api/keypackages/claim", views.claim, name="mls-claim"),
    path("api/users/<str:handle>", views.user, name="mls-user"),
    path("api/devices/<uuid:device_id>/revoke", views.revoke_sibling, name="mls-revoke-sibling"),
    path("api/devices/<uuid:device_id>/approve", views.approve_sibling, name="mls-approve-sibling"),
    path("api/users/<str:handle>/wait", views.wait_for, name="mls-wait-for"),
    path("api/groups", views.create_group, name="mls-create-group"),
    path("api/groups/commit", views.commit, name="mls-commit"),
    path("api/groups/leave", views.leave, name="mls-leave"),
    path("api/groups/messages", views.message, name="mls-message"),
    path("api/sync", views.sync, name="mls-sync"),
    path("api/ack", views.ack, name="mls-ack"),
    path("api/delivered", views.delivered, name="mls-delivered"),
    path("api/typing", views.typing, name="mls-typing"),
    path("api/events", views.events, name="mls-events"),
]
