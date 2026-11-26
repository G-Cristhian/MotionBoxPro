from django.urls import path

from . import views

urlpatterns = [
    path("csrf/", views.csrf, name="csrf"),
    path("register/", views.register, name="register"),
    path("login/", views.login, name="login"),
    path("logout/", views.logout, name="logout"),
    path("me/", views.me, name="me"),
    path("password/reset/", views.password_reset, name="password_reset"),
    path("password/reset/confirm/", views.password_reset_confirm, name="password_reset_confirm"),
    path("plan/", views.plan, name="plan"),
    path("plan/gold/", views.GoldView.as_view(), name="plan_gold"),
    path("plan/silver/", views.SilverView.as_view(), name="plan_silver"),
]
