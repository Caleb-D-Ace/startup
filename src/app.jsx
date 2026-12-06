import React, { useState } from 'react';
import 'bootstrap/dist/css/bootstrap.min.css';
import './app.css';
import { BrowserRouter, NavLink, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './AuthContext';
import { AvatarIcon } from './canvas/AvatarIcon';
import { getLevelProgress } from './canvas/xp';
import {Wall} from './wall/wall'
import {Artists} from './artists/artists'
import {Profile} from './profile/profile'
import {About} from './about/about'

export default function App() {
    return (
        <BrowserRouter>
          <AuthProvider>
            <div className="body bg-dark text-light">
                <header className="site-header">
                <div id="brand">
                    <h1 className="brand-logo"><NavLink to="/"><img src="images/paintwall_logo.png" alt="Paintwall home" /></NavLink></h1>
                </div>

                <nav className="site-nav">
                    <ul>
                    <li><NavLink to="/"><span className="nav-label-full">The Wall</span><span className="nav-label-short">Wall</span></NavLink></li>
                    <li><NavLink to="/artists"><span className="nav-label-full">Top Artists</span><span className="nav-label-short">Artists</span></NavLink></li>
                    <li><NavLink to="/profile"><span className="nav-label-full">My Avatar</span><span className="nav-label-short">Avatar</span></NavLink></li>
                    <li className="nav-about-wide"><NavLink to="/about">About</NavLink></li>
                    </ul>
                </nav>

                <input type="checkbox" id="nav-auth-toggle" className="auth-toggle-input" />
                <label htmlFor="nav-auth-toggle" className="hamburger-btn">
                <img src="images/hamburger_icon.png" alt="Account menu" />
                </label>
                <label htmlFor="nav-auth-toggle" className="auth-backdrop" aria-hidden="true"></label>

                <AuthPanel />
                </header>

                <main>
                    <Routes>
                        <Route path="/" element={<Wall />} />
                        <Route path="/artists" element={<Artists />} />
                        <Route path="/profile" element={<Profile />} />
                        <Route path="/about" element={<About />} />
                    </Routes>
                </main>

                <footer className="site-footer">
                <p>
                    Paintwall &mdash; a startup project by Caleb D for CS 260.
                    <a href="https://github.com/Caleb-D-Ace/startup" target="_blank" rel="noopener"> View source on GitHub</a>
                </p>

                <label className="theme-switcher" htmlFor="theme-toggle">
                    <span>Light mode</span>
                    <input type="checkbox" id="theme-toggle" className="theme-toggle-input" />
                </label>

                </footer>
            </div>
          </AuthProvider>
        </BrowserRouter>
    );
}

// Replaces public/js/auth.js's imperative DOM manipulation (getElementById +
// toggling .hidden) with React state. That old script and React both tried
// to own the same #auth-form/#profile-panel nodes, which put the DOM out of
// sync with what React thought it had rendered -- this component is the fix,
// not just a port: login state now lives in React, so there's nothing left
// for a separate script to fight over.
function AuthPanel() {
  const { username: loggedInAs, login, logout, avatarVersion, xp } = useAuth();
  const [usernameInput, setUsernameInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authError, setAuthError] = useState('');
  // null -- show the Login/Register choice buttons. 'login' | 'register' --
  // show the username/password form. The form itself still goes through the
  // same create-then-fallback-to-login call either way (see AuthContext) --
  // this is purely which buttons are visible, not two different backend
  // flows.
  const [authMode, setAuthMode] = useState(null);

  async function handleSubmit(event) {
    event.preventDefault();
    const trimmed = usernameInput.trim();
    if (!trimmed) {
      return;
    }
    const result = await login(trimmed, passwordInput);
    if (result.ok) {
      setUsernameInput('');
      setPasswordInput('');
      setAuthError('');
      setAuthMode(null);
    } else {
      setAuthError(result.error);
    }
  }

  function handleBack() {
    setAuthMode(null);
    setAuthError('');
  }

  function handleLogout() {
    logout();
    setAuthMode(null);
  }

  if (loggedInAs) {
    const levelProgress = getLevelProgress(xp);
    return (
      <div id="header-auth" className="site-auth">
        <div id="profile-panel">
          <AvatarIcon username={loggedInAs} avatarVersion={avatarVersion} size={28} />
          <span className="profile-greeting">
            Welcome, <span id="current-username">{loggedInAs}</span>{' '}
            <span id="user-level">(Level {levelProgress.level})</span>
          </span>
          <meter
            id="header-xp-bar"
            min="0"
            max={levelProgress.xpForThisLevel}
            value={levelProgress.currentLevelXp}
            aria-label="Experience toward next level"
          ></meter>
          <button type="button" id="logout-btn" onClick={handleLogout}>Logout</button>
        </div>
        <NavLink to="/about" className="about-link">About</NavLink>
      </div>
    );
  }

  if (authMode === null) {
    return (
      <div id="header-auth" className="site-auth">
        <div className="auth-choice">
          <button type="button" id="login-choice-btn" onClick={() => setAuthMode('login')}>Login</button>
          <button type="button" id="register-choice-btn" onClick={() => setAuthMode('register')}>Register</button>
        </div>
        <NavLink to="/about" className="about-link">About</NavLink>
      </div>
    );
  }

  return (
    <div id="header-auth" className="site-auth">
      <form id="auth-form" onSubmit={handleSubmit}>
        <div className="field field-tooltip-wrap">
          <label htmlFor="username">Username</label>
          <input
            type="text"
            id="username"
            name="username"
            placeholder="Username"
            required
            value={usernameInput}
            onChange={(event) => setUsernameInput(event.target.value)}
          />
          {authMode === 'register' && (
            <p className="field-tooltip" role="tooltip">
              Password is optional -- leave it blank if you don't need to protect this username.
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            type="password"
            id="password"
            name="password"
            placeholder="Password"
            value={passwordInput}
            onChange={(event) => setPasswordInput(event.target.value)}
          />
        </div>

        {authError && <p className="field-error" role="alert">{authError}</p>}

        <button type="button" id="auth-back-btn" onClick={handleBack}>Back</button>
        <button type="submit" id="login-btn">{authMode === 'register' ? 'Register' : 'Login'}</button>
      </form>
      <NavLink to="/about" className="about-link">About</NavLink>
    </div>
  );
}

