export type SeedProduct = {
  id: string;
  title: string;
  price: number;
  stock: number;
  imagePath: string;
  imageUrlPath: string;
  imagePrompt: string;
  caption: string;
};

export type SeedSeller = {
  id: string;
  phoneNumber: string;
  businessName: string;
  category: string;
  pickupArea: string;
  products: SeedProduct[];
};

type ProductTemplate = { title: string; visual: string; price: number; stock: number };
type SellerCategory = { label: string; category: string; brands: string[]; products: ProductTemplate[] };

const locations = ["Yaba, Lagos", "Wuse 2, Abuja", "GRA, Port Harcourt", "Bodija, Ibadan", "Nassarawa, Kano", "Independence Layout, Enugu", "GRA, Benin City", "Kuto, Abeokuta", "Tanke, Ilorin", "Barnawa, Kaduna"];
const categoryColours = [
  ["Black", "Tan", "Forest Green", "Navy", "Burgundy"],
  ["Black", "Tan", "Forest Green", "Navy", "Burgundy"],
  ["Black", "Tan", "Forest Green", "Navy", "Burgundy"],
  ["Black", "Tan", "Forest Green", "Navy", "Burgundy"],
  ["Amber", "Ivory", "Clear", "White", "Golden"],
  ["Natural Black", "Dark Brown", "Jet Black", "Black", "Burgundy"],
  ["Black", "Sand", "Forest Green", "Navy", "Burgundy"],
  ["White", "Silver", "Black", "Clear", "Black"],
  ["Black", "Stainless Steel", "Silver", "White", "Black"],
  ["Black", "Stainless Steel", "Natural Bamboo", "Clear", "White"],
  ["Black", "Walnut", "Cream", "Natural Oak", "Walnut"],
  ["White", "Golden", "Cream", "Red", "Natural"],
  ["Pink", "Navy", "Blue", "Sky Blue", "Navy"],
  ["White", "Cream", "Grey", "Sage Green", "White"],
  ["Navy", "Blue", "Assorted", "Black", "Silver"],
  ["Black", "Forest Green", "Assorted", "Black", "Navy"],
  ["Black", "Charcoal", "Red", "Blue", "Black"],
  ["Gold-Tone", "Red", "Gold-Tone", "White", "Gold-Tone"],
  ["Cream", "Terracotta", "Multicolour", "Amber", "Natural"],
  ["Green", "Blue", "Grey", "Black", "Green"],
] as const;

const categories: SellerCategory[] = [
  category("Women's Fashion", "Fashion", ["Abeni", "Zuri", "Adunni", "Kora", "Imani"], [
    product("Linen Co-ord Set", "a tailored women's linen two-piece shirt and trouser set", 38_500, 8),
    product("Ankara Midi Dress", "a refined Ankara-print midi dress with clean tailoring", 45_000, 10),
    product("Silk Wrap Blouse", "a softly draped women's silk wrap blouse", 29_500, 12),
    product("Pleated Maxi Skirt", "a full-length pleated women's skirt with crisp folds", 32_000, 9),
    product("Cotton Lounge Set", "a premium women's cotton lounge set", 27_500, 14),
  ]),
  category("Men's Wear", "Fashion", ["Obinna", "Arewa", "Tunde", "Seyi", "Mazi"], [
    product("Senator Kaftan", "a well-tailored men's senator kaftan set", 52_000, 7),
    product("Linen Long-Sleeve Shirt", "a breathable men's linen long-sleeve shirt", 24_500, 15),
    product("Tailored Chinos", "a pair of slim tailored men's chino trousers", 28_000, 11),
    product("Cotton Polo Shirt", "a heavyweight men's cotton polo shirt", 18_500, 20),
    product("Agbada Three-Piece Set", "an elegant embroidered men's three-piece agbada", 95_000, 5),
  ]),
  category("Footwear", "Fashion", ["Dapper", "Kano", "Maison", "Stride", "Eko"], [
    product("Leather Penny Loafers", "a pair of genuine leather men's penny loafers", 42_500, 9),
    product("Tassel Loafers", "a pair of polished leather tassel loafers", 45_000, 8),
    product("Minimal Sneakers", "a pair of clean low-top leather sneakers", 36_000, 13),
    product("Women's Block-Heel Sandals", "a pair of refined women's block-heel sandals", 31_500, 10),
    product("Children's School Shoes", "a pair of durable children's lace-up school shoes", 22_000, 16),
  ]),
  category("Bags", "Fashion", ["Aso", "Naya", "Lagos Leather", "Morenike", "Tara"], [
    product("Structured Handbag", "a structured women's leather handbag with brass hardware", 48_000, 6),
    product("Everyday Tote Bag", "a spacious leather everyday tote bag", 39_500, 10),
    product("Crossbody Saddle Bag", "a compact leather crossbody saddle bag", 32_500, 12),
    product("Laptop Work Bag", "a professional padded leather laptop work bag", 55_000, 7),
    product("Travel Weekender", "a premium canvas-and-leather travel weekender bag", 62_000, 5),
  ]),
  category("Beauty", "Beauty", ["GlowHaus", "Nne Skin", "Sade Beauty", "Lush Lagos", "Amara Glow"], [
    product("Vitamin C Face Serum", "an unbranded amber glass skincare serum bottle with dropper", 14_500, 24),
    product("Shea Body Butter", "an unbranded jar of rich whipped shea body butter", 9_500, 30),
    product("Gentle Gel Cleanser", "an unbranded pump bottle of clear gentle facial cleanser", 11_000, 22),
    product("Hydrating Face Cream", "an unbranded premium jar of hydrating face cream", 13_500, 18),
    product("Body Oil Set", "three unbranded glass bottles of nourishing body oil", 17_000, 16),
  ]),
  category("Hair", "Beauty", ["Crown", "Ada Hair", "Mane Room", "Kinky Co", "Silk Strands"], [
    product("Body Wave Wig", "a realistic human-hair body-wave wig on a neutral mannequin head", 85_000, 6),
    product("Kinky Curly Wig", "a realistic dense kinky-curly wig on a neutral mannequin head", 72_000, 8),
    product("Bone-Straight Wig", "a realistic sleek bone-straight wig on a neutral mannequin head", 110_000, 5),
    product("Braided Bob Wig", "a neatly braided bob wig on a neutral mannequin head", 48_000, 9),
    product("Natural Hair Extension Set", "bundled natural-texture hair extensions arranged neatly", 35_000, 12),
  ]),
  category("Electronics", "Gadgets", ["VoltHub", "CoreTech", "Naija Devices", "Circuit", "Prime Gadgets"], [
    product("20000mAh Power Bank", "a matte rectangular 20000mAh power bank with accurate USB-C and USB ports", 31_500, 20),
    product("Portable Bluetooth Speaker", "a compact fabric-covered portable Bluetooth speaker", 28_000, 14),
    product("Wireless Earbuds", "a pair of unbranded wireless earbuds in an open charging case", 22_500, 25),
    product("Rechargeable Desk Fan", "a compact rechargeable desk fan with sturdy guard and controls", 26_000, 13),
    product("LED Study Lamp", "a modern adjustable LED study lamp with touch controls", 18_500, 17),
  ]),
  category("Phone Accessories", "Gadgets", ["Plugged", "MobileNest", "ChargePoint", "Pocket Tech", "Connect"], [
    product("USB-C Fast Charger", "an unbranded compact USB-C wall charger and braided cable", 12_500, 30),
    product("Magnetic Phone Stand", "a sturdy aluminium magnetic desktop phone stand", 9_500, 22),
    product("Braided Charging Cable Set", "three durable braided USB-C charging cables", 8_000, 35),
    product("Protective Phone Case", "a premium shock-resistant smartphone case with accurate cut-outs", 7_500, 28),
    product("Car Phone Mount", "an adjustable dashboard car phone mount", 11_500, 19),
  ]),
  category("Home Appliances", "Home", ["HomeHub", "LivingPro", "Casa Tech", "Urban Home", "ComfortPlus"], [
    product("6L Digital Air Fryer", "a realistic six-litre digital air fryer with accurate basket and handle", 78_000, 10),
    product("Two-Speed Blender", "an unbranded countertop blender with glass jar and steel blades", 46_000, 9),
    product("Electric Kettle", "a modern stainless-steel electric kettle", 24_500, 15),
    product("Steam Iron", "a practical steam iron with accurate soleplate and controls", 21_000, 18),
    product("Compact Microwave Oven", "a compact countertop microwave oven with realistic controls", 115_000, 6),
  ]),
  category("Kitchen", "Home", ["CookWell", "Kitcheneer", "Chop & Stir", "Pantry House", "TableCraft"], [
    product("Non-Stick Cookware Set", "a coordinated five-piece non-stick cookware set with lids", 68_000, 8),
    product("Stainless Cutlery Set", "a polished twenty-four-piece stainless cutlery set", 32_500, 14),
    product("Bamboo Chopping Board Set", "three smooth bamboo chopping boards in graduated sizes", 18_000, 16),
    product("Glass Food Container Set", "six clear glass food containers with fitted lids", 29_500, 12),
    product("Ceramic Dinner Set", "a coordinated twelve-piece ceramic dinnerware set", 42_000, 10),
  ]),
  category("Furniture", "Home", ["Oak & Loom", "RoomWorks", "Habitat NG", "Crafted Living", "Urban Wood"], [
    product("Ergonomic Mesh Chair", "a black ergonomic mesh office chair with accurate casters, arms and lumbar support", 90_000, 6),
    product("Two-Drawer Bedside Table", "a compact wooden bedside table with two drawers", 55_000, 8),
    product("Upholstered Accent Chair", "a modern upholstered accent chair with solid wood legs", 120_000, 5),
    product("Floating Wall Shelf Set", "three clean wooden floating wall shelves", 38_000, 11),
    product("Compact Writing Desk", "a compact wooden writing desk with one drawer", 135_000, 4),
  ]),
  category("Groceries", "Food", ["FreshBasket", "Pantry Direct", "MarketBox", "Daily Staples", "Harvest Mart"], [
    product("25kg Nigerian Rice", "a sealed unbranded twenty-five-kilogram bag of Nigerian rice", 48_000, 20),
    product("5L Vegetable Oil", "a clean unbranded five-litre container of golden vegetable oil", 18_500, 25),
    product("Bean Flour Pack", "a sealed unbranded food-grade pouch of fine bean flour", 7_500, 30),
    product("Dried Pepper Basket", "a neat woven basket filled with clean dried red peppers", 9_000, 18),
    product("Breakfast Grain Bundle", "an unbranded bundle of oats, millet and maize in clear sealed pouches", 16_500, 15),
  ]),
  category("Kids Fashion", "Fashion", ["Little Stars", "Mini Mode", "Kiddies Corner", "Tiny Trends", "Bright Kids"], [
    product("Girls Cotton Dress", "a well-made girl's cotton occasion dress displayed on a child-size mannequin", 18_500, 12),
    product("Boys Two-Piece Set", "a boy's coordinated cotton shirt and shorts set on a child-size mannequin", 21_000, 10),
    product("Children's Denim Jacket", "a durable children's denim jacket on a child-size mannequin", 19_500, 11),
    product("Kids Pyjama Set", "a soft children's cotton pyjama set arranged flat", 14_000, 18),
    product("School Cardigan", "a plain knitted children's school cardigan", 13_500, 16),
  ]),
  category("Baby", "Fashion", ["Nurture", "Baby Haven", "Little Nest", "Soft Start", "Tiny Care"], [
    product("Newborn Clothing Set", "a neatly arranged five-piece newborn cotton clothing set", 22_000, 14),
    product("Baby Swaddle Blanket", "a soft breathable cotton baby swaddle blanket folded neatly", 9_500, 20),
    product("Diaper Changing Mat", "a padded wipe-clean portable diaper changing mat", 12_500, 15),
    product("Baby Feeding Bowl Set", "a food-grade silicone baby bowl, spoon and cup set", 11_000, 18),
    product("Baby Bath Towel Set", "three hooded cotton baby bath towels folded neatly", 15_500, 12),
  ]),
  category("School Supplies", "Home", ["SchoolReady", "StudyBox", "ClassMate", "Bright Desk", "LearnWell"], [
    product("School Backpack", "a durable structured school backpack with padded straps", 18_500, 20),
    product("Insulated Lunch Bag", "a practical insulated school lunch bag with handle", 12_000, 18),
    product("Stationery Starter Set", "a neatly arranged unbranded school stationery set", 8_500, 30),
    product("Hardcover Notebook Pack", "five plain hardcover notebooks stacked neatly", 10_000, 25),
    product("Geometry Set", "a complete unbranded geometry instrument set in a clear case", 6_500, 28),
  ]),
  category("Fitness", "Home", ["FitNaija", "Active Core", "MoveWell", "Strong House", "Daily Motion"], [
    product("Adjustable Dumbbell Set", "a pair of compact adjustable dumbbells with secure plates", 48_000, 8),
    product("Yoga Mat", "a thick textured exercise yoga mat rolled with a carry strap", 16_500, 16),
    product("Resistance Band Set", "five colour-coded fabric resistance bands in a pouch", 13_000, 22),
    product("Skipping Rope", "a weighted adjustable skipping rope with ergonomic handles", 8_500, 25),
    product("Gym Duffel Bag", "a durable water-resistant gym duffel bag", 24_000, 14),
  ]),
  category("Auto Accessories", "Gadgets", ["DriveMate", "AutoNest", "RoadReady", "CarCare NG", "MotorHub"], [
    product("Portable Tyre Inflator", "a compact digital portable tyre inflator with hose", 32_000, 12),
    product("Car Seat Cover Set", "a complete fitted fabric car seat cover set", 45_000, 8),
    product("Emergency Tool Kit", "a compact roadside emergency tool kit in a hard case", 38_500, 10),
    product("Car Cleaning Set", "a coordinated car-cleaning brush and microfiber cloth set", 18_000, 17),
    product("Dashboard Organiser", "a non-slip dashboard organiser with phone compartment", 12_500, 20),
  ]),
  category("Jewellery", "Fashion", ["Aurelia", "Bead & Gold", "Noble Adorn", "Lustre", "Gem House"], [
    product("Hoop Earrings", "a pair of refined gold-tone hoop earrings", 12_500, 18),
    product("Beaded Statement Necklace", "a handcrafted Nigerian beaded statement necklace", 25_000, 10),
    product("Minimal Chain Bracelet", "a delicate gold-tone chain bracelet", 14_500, 16),
    product("Pearl Stud Set", "three pairs of realistic pearl stud earrings", 9_500, 22),
    product("Textured Cuff Bracelet", "a sculptural textured metal cuff bracelet", 18_500, 12),
  ]),
  category("Home Decor", "Home", ["Casa Calm", "Decor Lane", "Warm Spaces", "Nest & Nook", "Artful Home"], [
    product("Woven Throw Pillow", "a square woven decorative throw pillow with tactile texture", 16_000, 14),
    product("Ceramic Table Vase", "a sculptural matte ceramic table vase", 22_500, 11),
    product("Framed Abstract Print", "a tasteful abstract art print in a slim wooden frame", 28_000, 9),
    product("Scented Candle Set", "three unbranded glass scented candles with clean wax", 19_500, 15),
    product("Woven Storage Basket", "a handwoven natural-fibre storage basket", 24_000, 10),
  ]),
  category("Farm & Tools", "Home", ["GreenField", "FarmKit", "Grower Supply", "AgroBase", "FieldWorks"], [
    product("Garden Hand Tool Set", "a durable five-piece garden hand-tool set", 24_500, 14),
    product("Rechargeable Spray Pump", "a practical rechargeable agricultural spray pump", 58_000, 7),
    product("Heavy-Duty Work Gloves", "a pair of reinforced heavy-duty work gloves", 9_500, 25),
    product("Seedling Tray Pack", "a stack of sturdy reusable seedling trays", 12_000, 20),
    product("Watering Can", "a balanced ten-litre agricultural watering can", 14_500, 16),
  ]),
];

export const sellerSeedCatalogue: SeedSeller[] = categories.flatMap((group, categoryIndex) =>
  group.brands.map((brand, sellerVariant) => {
    const sellerNumber = categoryIndex * 5 + sellerVariant + 1;
    const sellerId = `seller-${String(sellerNumber).padStart(3, "0")}`;
    return {
      id: sellerId,
      phoneNumber: `+234810${String(sellerNumber).padStart(7, "0")}`,
      businessName: `${brand} ${group.label}`,
      category: group.category,
      pickupArea: locations[(sellerNumber - 1) % locations.length]!,
      products: group.products.map((template, productIndex) => {
        const colour = categoryColours[categoryIndex]?.[productIndex];
        if (!colour) throw new Error(`Missing seed colour for category ${categoryIndex + 1}, product ${productIndex + 1}.`);
        const title = `${brand} ${colour} ${template.title}`;
        const productId = `${sellerId}-product-${String(productIndex + 1).padStart(2, "0")}`;
        const categoryAssetId = `category-${String(categoryIndex + 1).padStart(2, "0")}`;
        const imageUrlPath = `/assets/seed/catalogue/${categoryAssetId}/product-${String(productIndex + 1).padStart(2, "0")}.webp`;
        const price = template.price + sellerVariant * 1_250;
        const stock = template.stock + sellerVariant;
        return {
          id: productId,
          title,
          price,
          stock,
          imagePath: `assets/seed/catalogue/${categoryAssetId}/product-${String(productIndex + 1).padStart(2, "0")}.webp`,
          imageUrlPath,
          caption: `Add product: ${title}, ₦${price.toLocaleString("en-NG")}, ${stock} available.`,
          imagePrompt: productImagePrompt(title, colour, template.visual),
        };
      }),
    };
  }),
);

function category(label: string, categoryName: string, brands: string[], products: ProductTemplate[]): SellerCategory {
  return { label, category: categoryName, brands, products };
}

function product(title: string, visual: string, price: number, stock: number): ProductTemplate {
  return { title, visual, price, stock };
}

function productImagePrompt(title: string, colour: string, visual: string): string {
  return [
    "Use case: product-mockup",
    "Asset type: Neo marketplace testing catalogue image, square ecommerce product photography",
    `Primary request: Create a photorealistic catalogue photograph of ${title}.`,
    "Scene/backdrop: Simple warm neutral studio surface and seamless background appropriate for a Nigerian online marketplace.",
    `Subject: ${visual}, primarily ${colour.toLowerCase()}, with accurate real-world construction and proportions.`,
    "Style/medium: Professional natural ecommerce product photography, realistic rather than glossy CGI.",
    "Composition/framing: One product or one clearly coordinated set only, centered three-quarter or front view, fully visible, generous padding, square crop.",
    "Lighting/mood: Soft diffused daylight with a subtle grounded contact shadow and honest material texture.",
    "Constraints: No people, hands, body parts, text, logo, watermark, fake label, price tag, decorative border, collage, duplicate product, liquid glass, glow, blur, or distorted geometry.",
  ].join("\n");
}
