import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import ProductCard from "@/components/catalog/ProductCard";
import { X, ShoppingCart, Share2, Phone, Twitter, Instagram, Facebook, Search, Link2 } from "lucide-react";
import { useCatalog, Catalog } from "@/hooks/useCatalog";
import { useProducts, Product } from "@/hooks/useProducts";
import { useCart } from "@/hooks/useCart";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/components/ui/use-toast";
import { getAdminProfile } from "@/hooks/useProfile";
import { refreshCurrentSession } from "@/integrations/supabase/authManager";
import { Helmet } from "react-helmet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getStorageUrl } from "@/utils/imageHelpers";
import ContactMethods from "@/components/catalog/ContactMethods";
import CartSidebar from "@/components/catalog/CartSidebar";
import TikTokIcon from "@/components/catalog/tiktokIcon";

// Support contacts fall back to the platform defaults.
// Social handles intentionally have NO fallback: a social button only
// appears when the seller has set their own handle/URL.
const DEFAULT_CONTACTS = {
  email_support: "tonshopdev@proton.me",
  whatsapp_support: "+2349038650178",
};

// Returns a trimmed handle/URL, or undefined when the seller hasn't set one
const cleanHandle = (value?: string | null) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const CatalogView = () => {
  const { slug } = useParams<{ slug: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [filteredProducts, setFilteredProducts] = useState<Product[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [sellerProfile, setSellerProfile] = useState<any>(null);
  const [adminProfile, setAdminProfile] = useState<any>(null);

  // Buyer returning from Flutterwave's hosted page via its Cancel link: ?payment_cancelled=1&order=<id>
  const cancelledOrderId = useMemo(() => {
    const params = new URLSearchParams(location.search);
    return params.get("payment_cancelled") === "1" ? params.get("order") : null;
  }, [location.search]);
  const paymentCancelled = location.state?.payment_cancelled || !!cancelledOrderId;
  const sessionStorageKey = `catalog_${slug}`;
  const productsStorageKey = `products_${slug}`;

  const { getCatalogBySlug } = useCatalog();
  const { getProducts } = useProducts(catalog?.id);

  const catalogId = useMemo(() => catalog?.id || `temp-${slug}`, [catalog?.id, slug]);
  const cart = useCart(catalogId);

  // Use ref to track if initial load is complete and prevent duplicate requests
  const hasLoadedInitially = useRef(false);
  const isLoadingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  
  const toggleCart = useCallback(() => {
    setIsCartOpen(prev => !prev);
  }, []);
  
  const closeCart = useCallback(() => {
    setIsCartOpen(false);
  }, []);

  const fetchSellerProfile = useCallback(async (userId: string) => {
    try {
      // Seller contact fields come from the catalog-safe view; the profiles table
      // no longer exposes other users' rows (migration 20261201002000).
      const { data, error } = await (supabase as any)
        .from("public_seller_profiles")
        .select("*")
        .eq("id", userId)
        .maybeSingle();
        
      if (error) return null;
      return data;
    } catch (error) {
      return null;
    }
  }, []);

  const getContactMethods = useCallback(() => {
    return {
      email: sellerProfile?.email_support || adminProfile?.email_support || DEFAULT_CONTACTS.email_support,
      whatsapp: sellerProfile?.whatsapp_support || adminProfile?.whatsapp_support || DEFAULT_CONTACTS.whatsapp_support,
      twitter: cleanHandle(sellerProfile?.twitter_handle),
      instagram: cleanHandle(sellerProfile?.instagram_handle),
      facebook: cleanHandle(sellerProfile?.facebook_handle),
      tiktok: cleanHandle(sellerProfile?.tiktok_handle),
    };
  }, [sellerProfile, adminProfile]);
  
  // Fetch admin profile once
  useEffect(() => {
    const fetchAdminProfileData = async () => {
      const adminData = await getAdminProfile();
      if (adminData) {
        setAdminProfile(adminData);
      }
    };

    fetchAdminProfileData();
  }, []);

  // Ask the server to confirm with Flutterwave and mark the order cancelled (once)
  const reconciledOrderRef = useRef<string | null>(null);
  useEffect(() => {
    if (!cancelledOrderId || reconciledOrderRef.current === cancelledOrderId) return;
    reconciledOrderRef.current = cancelledOrderId;
    supabase.functions
      .invoke("flutterwave-reconcile-order", { body: { orderId: cancelledOrderId, cancelled: true } })
      .then(({ error }) => {
        if (error) console.error("Failed to reconcile cancelled order:", error);
      });
  }, [cancelledOrderId]);

  // Show toast for cancelled payment once
  useEffect(() => {
    if (paymentCancelled) {
      toast({
        title: "Payment Cancelled",
        description: "Your payment was cancelled. You can try again when you're ready.",
        variant: "destructive",
      });
      
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [paymentCancelled]);

  // Main data loading effect - OPTIMIZED TO PREVENT DUPLICATE REQUESTS
  useEffect(() => {
    // Prevent duplicate requests
    if (isLoadingRef.current) {
      console.log("Already loading, skipping duplicate request");
      return;
    }

    if (!slug) {
      setIsLoading(false);
      return;
    }

    // Cancel any in-flight requests
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    let isMounted = true;

    const loadCatalogAndProducts = async () => {
      try {
        // Mark as loading
        isLoadingRef.current = true;

        // If we've already loaded and we're just navigating back (not from a cancelled payment),
        // use cached data to avoid unnecessary loading state
        if (hasLoadedInitially.current && !paymentCancelled) {
          const cachedCatalog = sessionStorage.getItem(sessionStorageKey);
          const cachedProducts = sessionStorage.getItem(productsStorageKey);

          if (cachedCatalog && cachedProducts && isMounted) {
            const catalogData = JSON.parse(cachedCatalog);
            const productsData = JSON.parse(cachedProducts);

            setCatalog(catalogData);
            if (Array.isArray(productsData)) {
              setProducts(productsData);
              setFilteredProducts(productsData);
            }

            setIsLoading(false);
            isLoadingRef.current = false;
            return;
          }
        }

        setIsLoading(true);

        // Try cache first for payment cancellation returns or initial load
        const cachedCatalog = sessionStorage.getItem(sessionStorageKey);
        const cachedProducts = sessionStorage.getItem(productsStorageKey);

        if (cachedCatalog && cachedProducts && paymentCancelled) {
          if (isMounted) {
            const catalogData = JSON.parse(cachedCatalog);
            const productsData = JSON.parse(cachedProducts);

            setCatalog(catalogData);
            if (Array.isArray(productsData)) {
              setProducts(productsData);
              setFilteredProducts(productsData);
            }

            if (catalogData.user_id && !sellerProfile) {
              const profile = await fetchSellerProfile(catalogData.user_id);
              if (profile && isMounted) {
                setSellerProfile(profile);
              }
            }

            setIsLoading(false);
            hasLoadedInitially.current = true;
            isLoadingRef.current = false;
            return;
          }
        }

        // Fetch fresh data
        const catalogData = await getCatalogBySlug(slug);

        // Check if request was aborted
        if (abortController.signal.aborted) {
          return;
        }

        if (!catalogData) {
          if (isMounted) {
            setIsLoading(false);
            isLoadingRef.current = false;
          }
          return;
        }

        if (!isMounted) return;

        setCatalog(catalogData);
        sessionStorage.setItem(sessionStorageKey, JSON.stringify(catalogData));

        const productsData = await getProducts(catalogData.id!);

        // Check if request was aborted
        if (abortController.signal.aborted) {
          return;
        }

        if (isMounted) {
          if (Array.isArray(productsData)) {
            setProducts(productsData);
            setFilteredProducts(productsData);
            sessionStorage.setItem(productsStorageKey, JSON.stringify(productsData));
          }

          if (catalogData.user_id) {
            const profile = await fetchSellerProfile(catalogData.user_id);
            if (profile && isMounted) {
              setSellerProfile(profile);
            }
          }

          hasLoadedInitially.current = true;
        }
      } catch (error: any) {
        // Ignore abort errors
        if (error.name === 'AbortError' || abortController.signal.aborted) {
          return;
        }

        if (isMounted) {
          toast({
            title: "Error",
            description: "Failed to load catalog. It may not exist or is not active.",
            variant: "destructive",
          });
        }
      } finally {
        if (isMounted) {
          setIsLoading(false);
          isLoadingRef.current = false;
        }
      }
    };

    loadCatalogAndProducts();

    return () => {
      isMounted = false;
      abortController.abort();
    };
  }, [slug]); // ONLY depend on slug, not on paymentCancelled or location.pathname

  // Handle payment cancellation state separately
  useEffect(() => {
    if (paymentCancelled) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [paymentCancelled]);

  // Visibility change handler - only reload after long absence
  useEffect(() => {
    if (!hasLoadedInitially.current) return;

    let wasHidden = false;
    let lastVisibleTime = Date.now();
    const VISIBILITY_THRESHOLD = 10 * 60 * 1000; // 10 minutes

    const handleVisibilityChange = async () => {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        lastVisibleTime = Date.now();
      } else if (wasHidden) {
        const hiddenDuration = Date.now() - lastVisibleTime;

        if (hiddenDuration > VISIBILITY_THRESHOLD && slug && catalog?.id) {
          try {
            await refreshCurrentSession();
            const catalogData = await getCatalogBySlug(slug);
            if (catalogData) {
              setCatalog(catalogData);
              sessionStorage.setItem(sessionStorageKey, JSON.stringify(catalogData));

              const productsData = await getProducts(catalogData.id!);
              if (Array.isArray(productsData)) {
                setProducts(productsData);
                setFilteredProducts(productsData);
                sessionStorage.setItem(productsStorageKey, JSON.stringify(productsData));
              }
            }
          } catch (error) {
            console.error("Error reloading data:", error);
          }
        }

        wasHidden = false;
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [slug, catalog?.id]);

  // Handle search
  useEffect(() => {
    if (searchTerm.trim() === '') {
      setFilteredProducts(products);
      return;
    }

    const lowercasedFilter = searchTerm.toLowerCase();
    const filtered = products.filter(item => {
      const nameMatch = item.name.toLowerCase().includes(lowercasedFilter);
      const descMatch = item.description?.toLowerCase().includes(lowercasedFilter);
      return nameMatch || descMatch;
    });

    setFilteredProducts(filtered);
  }, [searchTerm, products]);
  
  const addToCart = (productId: string, quantity: number) => {
    const productToAdd = products.find(p => p.id === productId);
    
    if (productToAdd) {
      cart.addItem({
        id: productToAdd.id!,
        name: productToAdd.name,
        price: productToAdd.price,
        image_url: productToAdd.image_url,
        image_urls: productToAdd.image_urls,
      });
      
      toast({
        title: "Added to cart",
        description: `${quantity} × ${productToAdd.name} added to cart`,
        duration: 2000,
      });
      // Cart sidebar is no longer auto-opened; the sticky "View cart" bar
      // and the header cart button let the shopper open it when ready.
    }
  };
  
  const shareOnWhatsApp = () => {
    const text = `Check out this catalog: ${window.location.href}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  };
  
  const shareOnTwitter = () => {
    const text = `Check out this amazing catalog: ${catalog?.name}`;
    window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(window.location.href)}`, '_blank');
  };
  
  const shareOnFacebook = () => {
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(window.location.href)}`, '_blank');
  };
  
  const shareOnTikTok = () => {
    navigator.clipboard.writeText(window.location.href);
    toast({
      title: "Link copied for TikTok",
      description: "Link copied! Paste it in your TikTok video description or comments.",
    });
  };
  
  const shareOnInstagram = () => {
    navigator.clipboard.writeText(window.location.href);
    toast({
      title: "Link copied for Instagram",
      description: "Link copied! Paste it in your Instagram bio or story.",
    });
  };
  
  const copyLink = () => {
    navigator.clipboard.writeText(window.location.href);
    toast({
      title: "Link copied",
      description: "Catalog link copied to clipboard",
    });
  };
  
  const proceedToCheckout = () => {
    if (slug) {
      navigate(`/checkout/${slug}`);
    }
  };

  const getWhatsAppLink = (number: string) => {
    const cleanNumber = number.replace(/\s+/g, '');
    return `https://wa.me/${cleanNumber.startsWith('+') ? cleanNumber.substring(1) : cleanNumber}`;
  };

  const getTwitterLink = (handle: string) => {
    if (handle.startsWith('http')) return handle;
    return `https://twitter.com/${handle.startsWith('@') ? handle.substring(1) : handle}`;
  };

  const getInstagramLink = (handle: string) => {
    if (handle.startsWith('http')) return handle;
    return `https://instagram.com/${handle.startsWith('@') ? handle.substring(1) : handle}`;
  };

  const getFacebookLink = (handle: string) => {
    if (handle.startsWith('http')) return handle;
    return `https://facebook.com/${handle}`;
  };
  
  const getTikTokLink = (handle: string) => {
    if (handle.startsWith('http')) return handle;
    return `https://tiktok.com/@${handle.replace(/^@/, '')}`;
  };
  
  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-Tonstores-green"></div>
      </div>
    );
  }

  if (!catalog) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center p-8">
          <h2 className="text-2xl font-bold mb-2">Catalog Not Found</h2>
          <p className="text-gray-600 mb-6">
            The catalog you're looking for may not exist or is not active.
          </p>
        </div>
      </div>
    );
  }
  
  const contactMethods = getContactMethods();
  const cartCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Helmet>
        <title>{catalog?.name || "Product Catalog"} - Shop Online | Tonstores Hub</title>
        <meta name="description" content={catalog?.description || `Shop ${catalog?.name || "quality products"} online with secure payment and fast delivery.`} />
        <link rel="canonical" href={window.location.href} />
        <meta property="og:type" content="website" />
        <meta property="og:title" content={`${catalog?.name || "Shop Online"}`} />
        <meta property="og:url" content={window.location.href} />
      </Helmet>
      
      <header className="bg-background border-b border-border sticky top-0 z-40 pt-[env(safe-area-inset-top)]">
        <div className="max-w-6xl mx-auto px-4 flex items-center gap-3 h-[60px]">
          {sellerProfile?.avatar_url ? (
            <img src={getStorageUrl(sellerProfile.avatar_url)} alt="" className="w-9 h-9 rounded-full object-cover flex-none" />
          ) : (
            <div className="w-9 h-9 rounded-full bg-Tonstores-green text-white font-extrabold flex items-center justify-center flex-none">
              {catalog.name?.charAt(0).toUpperCase()}
            </div>
          )}
          <span className="font-extrabold truncate flex-1">{catalog.name}</span>
          <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="flex items-center space-x-1 sm:space-x-2 h-9">
                    <Share2 size={18} />
                    <span className="hidden sm:inline">Share</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onClick={shareOnWhatsApp} className="cursor-pointer py-2">
                    <Phone className="mr-2 h-4 w-4 text-green-600" />
                    <span>WhatsApp</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={shareOnTwitter} className="cursor-pointer py-2">
                    <Twitter className="mr-2 h-4 w-4 text-blue-500" />
                    <span>Twitter</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={shareOnFacebook} className="cursor-pointer py-2">
                    <Facebook className="mr-2 h-4 w-4 text-blue-600" />
                    <span>Facebook</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={shareOnTikTok} className="cursor-pointer py-2">
                    <TikTokIcon className="mr-2 h-4 w-4" />
                    <span>TikTok</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={shareOnInstagram} className="cursor-pointer py-2">
                    <Instagram className="mr-2 h-4 w-4 text-pink-500" />
                    <span>Instagram</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={copyLink} className="cursor-pointer py-2">
                    <Link2 className="mr-2 h-4 w-4" />
                    <span>Copy Link</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
          <Button variant="outline" size="sm" className="relative h-9" onClick={toggleCart} aria-label="Open cart">
            <ShoppingCart size={18} />
            <span className="hidden sm:inline ml-2">Cart</span>
            {cartCount > 0 && (
              <span className="absolute -top-2 -right-2 bg-Tonstores-green text-white text-[11px] font-bold min-w-[20px] h-5 px-1 rounded-full flex items-center justify-center">
                {cartCount}
              </span>
            )}
          </Button>
        </div>
      </header>

      <main className="flex-grow max-w-6xl w-full mx-auto px-4 pb-4">
        <section className="pt-6 pb-2 text-center">
          <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight leading-tight mb-2">{catalog.name}</h1>
          {catalog.description && (
            <p className="text-muted-foreground max-w-xl mx-auto mb-4">{catalog.description}</p>
          )}
          <div className="flex flex-wrap justify-center gap-2 mb-4">
            <span className="bg-accent text-Tonstores-green text-[13px] font-semibold px-3 py-1 rounded-full">Secure checkout</span>
            <span className="bg-accent text-Tonstores-green text-[13px] font-semibold px-3 py-1 rounded-full">Track your order</span>
          </div>
          {sellerProfile?.whatsapp_support && (
            <a
              href={getWhatsAppLink(sellerProfile.whatsapp_support)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 bg-Tonstores-green hover:bg-Tonstores-greendark text-white font-bold px-5 py-3 rounded-lg"
            >
              <Phone size={18} /> Chat with seller on WhatsApp
            </a>
          )}
        </section>

        <div className="sticky top-[calc(60px+env(safe-area-inset-top))] z-30 bg-background py-3">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={20} />
            <Input
              type="search"
              placeholder="Search products"
              aria-label="Search products"
              className="pl-10 pr-10 h-11 rounded-lg"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
            {searchTerm && (
              <Button variant="ghost" size="icon" className="absolute right-1 top-1/2 -translate-y-1/2 h-8 w-8" onClick={() => setSearchTerm('')} aria-label="Clear search">
                <X size={18} />
              </Button>
            )}
          </div>
          {searchTerm && (
            <p className="text-sm text-muted-foreground mt-2">
              {filteredProducts.length} {filteredProducts.length === 1 ? 'product' : 'products'} found
            </p>
          )}
        </div>

        {filteredProducts.length === 0 ? (
          <div className="text-center py-16">
            <h3 className="text-xl font-bold mb-2">No products found</h3>
            <p className="text-muted-foreground">
              {products.length === 0 ? "This catalog has no products yet." : "Nothing matches your search."}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4 mt-1">
            {filteredProducts.map(product => (
              <ProductCard
                key={product.id}
                id={product.id!}
                name={product.name}
                description={product.description || ""}
                price={product.price}
                imageUrl={product.image_url ? getStorageUrl(product.image_url) : "/placeholder.svg"}
                imageUrls={product.image_urls ? product.image_urls.map(url => getStorageUrl(url)) : []}
                inStock={product.in_stock}
                stockQuantity={product.stock_quantity}
                lowStockThreshold={product.low_stock_threshold}
                onAddToCart={addToCart}
              />
            ))}
          </div>
        )}

        <ContactMethods
          contactMethods={contactMethods}
          hasSellerContacts={!!(sellerProfile?.whatsapp_support || sellerProfile?.email_support)}
          getWhatsAppLink={getWhatsAppLink}
          getTwitterLink={getTwitterLink}
          getInstagramLink={getInstagramLink}
          getFacebookLink={getFacebookLink}
          getTikTokLink={getTikTokLink}
        />

      </main>

      <footer className={`w-full mt-auto ${cartCount > 0 ? "pb-28" : "pb-4"}`}>
        <p className="text-center text-sm text-muted-foreground py-6">
          Made with <b className="text-Tonstores-green">Tonstores</b> ·{" "}
          <a href="/register" className="text-Tonstores-green font-bold">Create your free catalog</a>
        </p>
      </footer>

      {cartCount > 0 && !isCartOpen && (
        <div className="fixed inset-x-0 bottom-0 z-40 bg-background border-t border-border px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            onClick={toggleCart}
            className="w-full max-w-6xl mx-auto flex items-center justify-between bg-Tonstores-green hover:bg-Tonstores-greendark text-white font-bold rounded-xl px-5 py-3.5"
          >
            <span>{cartCount} {cartCount === 1 ? "item" : "items"}</span>
            <span>View cart · ₦{(cart.total / 100).toLocaleString("en-NG")}</span>
          </button>
        </div>
      )}
      
      <CartSidebar
        isOpen={isCartOpen}
        onClose={closeCart}
        cart={cart}
        onProceedToCheckout={proceedToCheckout}
      />
    </div>
  );
};

export default CatalogView;
