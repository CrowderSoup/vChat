from django.contrib.auth.models import AbstractUser


class User(AbstractUser):
    """A person on vChat. They sign in through Pocket ID; `username` is their
    Pocket ID username, and their handle (@aaron)."""

    @property
    def handle(self) -> str:
        return self.username

    @property
    def display_name(self) -> str:
        return self.first_name or self.username
